import crypto from "node:crypto";
import type { AppConfig } from "../config.js";
import type {
  Esp32State,
  GestureEvent,
  LLMInferenceTrace,
  ServiceHealth,
  SpotifyPlaybackState,
  SystemSnapshot,
  SystemStats,
} from "../interfaces/events.js";
import {
  GESTURE_ACTION_MAP,
  isKnownGesture,
  resolveEsp32Command,
  type SpotifyAction,
} from "../interfaces/gesture.js";
import type {
  DetectedGesturePayload,
  Esp32AckPayload,
  Esp32StatusPayload,
} from "../interfaces/mqtt.js";
import type { InfluxService } from "./influxService.js";
import type { LlmService } from "./llmService.js";
import { mqttTopicMatches, type MqttService } from "./mqttService.js";
import type { SpotifyService } from "./spotifyService.js";
import type { WeatherService } from "./weatherService.js";

const MAX_EVENT_HISTORY = 200;
const HEARTBEAT_TIMEOUT_MS = 65_000;

export function normalizeTimestampToMs(rawTimestamp: number | undefined): number {
  if (typeof rawTimestamp !== "number" || !Number.isFinite(rawTimestamp)) {
    return Date.now();
  }
  // Unix epoch seconds (e.g. 1796608004.703692) -> convert to milliseconds
  return rawTimestamp < 1e12
    ? Math.round(rawTimestamp * 1000)
    : Math.round(rawTimestamp);
}

export interface GestureProcessorHooks {
  onGestureEvent?: (event: GestureEvent) => void;
  onStatsUpdate?: (stats: SystemStats) => void;
  onEsp32Update?: (esp32: Esp32State) => void;
  onHealthUpdate?: (health: ServiceHealth) => void;
  onBufferUpdate?: (gestureBuffer: string[], recentCommands: string[]) => void;
  onConfigUpdate?: (config: {
    confidenceThreshold: number;
    gestureBufferSize: number;
    debounceMs: number;
  }) => void;
}

export class GestureProcessor {
  private readonly events: GestureEvent[] = [];
  private readonly gestureBuffer: string[] = [];
  private readonly recentCommands: string[] = [];
  private lastLlmTrace: LLMInferenceTrace | null = null;
  private armedMode = false;
  private pipelineOnline = false;
  private pipelineStatusUpdatedAt: number | null = null;
  private confidenceThreshold: number;
  private lastMqttSeen: { label: string; timestamp: number } | null = null;
  private readonly lastGestureAt = new Map<string, number>();
  private readonly lastCommandSentAt = new Map<string, number>();
  private heartbeatWatchdog: NodeJS.Timeout | null = null;
  private suppressExternalSync = 0;
  private lastSyncedPlayback: {
    initialized: boolean;
    isPlaying: boolean;
    volumePercent: number;
    trackName: string;
  } = {
    initialized: false,
    isPlaying: true,
    volumePercent: 60,
    trackName: "",
  };

  private esp32: Esp32State = {
    online: false,
    deviceId: "rishir-esp32",
    ip: null,
    tempC: null,
    ledState: "IDLE",
    ledColor: null,
    lastCommand: null,
    lastAckCommand: null,
    lastAckLatencyMs: null,
    lastHeartbeatAt: null,
    rssi: null,
    uptimeSec: null,
    volume: null,
    lastButtonPressedAt: null,
  };

  private stats: SystemStats = {
    totalEvents: 0,
    modelCount: 0,
    llmCount: 0,
    manualCount: 0,
    averageConfidence: 0,
    gestureCounts: {},
  };

  private confidenceSum = 0;
  private hooks: GestureProcessorHooks = {};

  constructor(
    private readonly config: AppConfig,
    private readonly mqtt: MqttService,
    private readonly spotify: SpotifyService,
    private readonly llm: LlmService,
    private readonly weather: WeatherService,
    private readonly influx: InfluxService,
  ) {
    this.confidenceThreshold = config.confidenceThreshold;
  }

  setHooks(hooks: GestureProcessorHooks): void {
    this.hooks = hooks;
  }

  registerMqttHandlers(): void {
    const topics = this.mqtt.getTopics();

    this.mqtt.registerListener({
      topic: topics.GESTURE_WILDCARD,
      qos: 1,
      callback: (topic, payload, packetRetain) => {
        if (topic === topics.GESTURE_STATUS || topic === topics.COMMAND_STATUS) {
          const text = payload.toString("utf8").trim();
          if (text.startsWith("{")) {
            const parsed = this.safeJsonParse<Esp32StatusPayload>(payload);
            if (parsed) this.handleEsp32Status(parsed);
          } else {
            this.handlePipelineStatus(payload, Boolean(packetRetain));
          }
          return;
        }
        if (topic === topics.COMMAND_ACK) {
          const parsed = this.safeJsonParse<Esp32AckPayload>(payload);
          if (parsed && typeof parsed.command === "string") {
            this.handleEsp32Ack(parsed);
          }
          return;
        }
        if (topic === topics.GESTURE) {
          return this.handleMqttGestureMessage(payload);
        }
        // Ignore outgoing command echo (rishir/gesture/command) and other subtopics
      },
    });

    this.mqtt.registerListener({
      topic: topics.ESP32_WILDCARD,
      qos: 0,
      callback: (topic, payload) => {
        this.handleEsp32TelemetryTopic(topic, payload);
      },
    });

    if (!mqttTopicMatches(topics.GESTURE_WILDCARD, topics.COMMAND_STATUS)) {
      this.mqtt.registerListener({
        topic: topics.COMMAND_STATUS,
        qos: 0,
        callback: (_topic, payload) => {
          const parsed = this.safeJsonParse<Esp32StatusPayload>(payload);
          if (!parsed) return;
          this.handleEsp32Status(parsed);
        },
      });
    }

    if (!mqttTopicMatches(topics.GESTURE_WILDCARD, topics.COMMAND_ACK)) {
      this.mqtt.registerListener({
        topic: topics.COMMAND_ACK,
        qos: 1,
        callback: (_topic, payload) => {
          const parsed = this.safeJsonParse<Esp32AckPayload>(payload);
          if (!parsed || typeof parsed.command !== "string") return;
          this.handleEsp32Ack(parsed);
        },
      });
    }

    this.mqtt.onConnectionChange(() => {
      this.hooks.onHealthUpdate?.(this.getHealth());
    });

    this.influx.onStatusChange(() => {
      this.hooks.onHealthUpdate?.(this.getHealth());
    });

    this.spotify.onStateChange((playback) => {
      this.hooks.onHealthUpdate?.(this.getHealth());
      this.handleExternalSpotifyStateChange(playback);
    });
  }

  private handlePipelineStatus(payload: Buffer, retain: boolean): void {
    const text = payload.toString("utf8").trim().toLowerCase();
    if (text !== "online" && text !== "offline") return;

    this.pipelineOnline = text === "online";
    this.pipelineStatusUpdatedAt = Date.now();
    console.log(
      `[GesturePipeline] Status: ${text}${retain ? " (retained)" : ""}`,
    );
    this.hooks.onHealthUpdate?.(this.getHealth());
  }

  private async handleMqttGestureMessage(payload: Buffer): Promise<void> {
    const parsed = this.safeJsonParse<Record<string, unknown>>(payload);
    if (!parsed || typeof parsed !== "object") {
      return;
    }

    const rawLabel =
      typeof parsed.label === "string"
        ? parsed.label.trim()
        : typeof parsed.gesture === "string"
          ? parsed.gesture.trim()
          : "";

    // Spec 3.5: ignore any message whose label isn't one of the 7 valid labels
    if (!isKnownGesture(rawLabel)) {
      return;
    }

    const rawConfidence = parsed.confidence;
    if (typeof rawConfidence !== "number" || !Number.isFinite(rawConfidence)) {
      return;
    }

    const rawTimestamp = parsed.timestamp;
    if (typeof rawTimestamp !== "number" || !Number.isFinite(rawTimestamp)) {
      return;
    }

    // Spec 3.5: drop QoS 1 duplicate delivery where (label, timestamp) matches previous
    if (
      this.lastMqttSeen &&
      this.lastMqttSeen.label === rawLabel &&
      this.lastMqttSeen.timestamp === rawTimestamp
    ) {
      return;
    }
    this.lastMqttSeen = { label: rawLabel, timestamp: rawTimestamp };

    // A live gesture means the pipeline is active even if retained status wasn't seen yet
    if (!this.pipelineOnline) {
      this.pipelineOnline = true;
      this.pipelineStatusUpdatedAt = Date.now();
      this.hooks.onHealthUpdate?.(this.getHealth());
    }

    await this.handleDetectedGesture({
      label: rawLabel,
      confidence: Math.min(1, Math.max(0, rawConfidence)),
      timestamp: normalizeTimestampToMs(rawTimestamp),
    });
  }

  private handleEsp32TelemetryTopic(topic: string, payload: Buffer): void {
    const topics = this.mqtt.getTopics();
    const text = payload.toString("utf8").trim();
    const now = Date.now();

    switch (topic) {
      case topics.ESP32_STATUS: {
        const lower = text.toLowerCase();
        if (lower !== "online" && lower !== "offline") return;
        this.esp32 = {
          ...this.esp32,
          online: lower === "online",
          lastHeartbeatAt: lower === "online" ? now : this.esp32.lastHeartbeatAt,
        };
        void this.influx.writeEsp32Status(this.esp32, now);
        break;
      }
      case topics.ESP32_IP:
        this.esp32 = { ...this.esp32, ip: text || null, online: true, lastHeartbeatAt: now };
        break;
      case topics.ESP32_TEMP: {
        const tempC = Number(text);
        if (!Number.isFinite(tempC)) return;
        this.esp32 = { ...this.esp32, tempC, online: true, lastHeartbeatAt: now };
        break;
      }
      case topics.ESP32_RSSI: {
        const rssi = Number(text);
        if (!Number.isFinite(rssi)) return;
        this.esp32 = { ...this.esp32, rssi: Math.round(rssi), online: true, lastHeartbeatAt: now };
        void this.influx.writeEsp32Status(this.esp32, now);
        break;
      }
      case topics.ESP32_UPTIME: {
        const uptimeMs = Number(text);
        if (!Number.isFinite(uptimeMs)) return;
        this.esp32 = {
          ...this.esp32,
          uptimeSec: Math.round(uptimeMs / 1000),
          online: true,
          lastHeartbeatAt: now,
        };
        break;
      }
      case topics.ESP32_BUTTON:
        if (text.toLowerCase() === "pressed") {
          this.esp32 = {
            ...this.esp32,
            lastButtonPressedAt: now,
            online: true,
            lastHeartbeatAt: now,
          };
        }
        break;
      default:
        return;
    }

    this.hooks.onEsp32Update?.(this.getEsp32State());
  }

  private handleEsp32Status(payload: Esp32StatusPayload): void {
    const now = Date.now();
    const ledLabel =
      payload.ledState ||
      (payload.led === true ? "ACTIVE" : payload.led === false ? "IDLE" : this.esp32.ledState);
    this.esp32 = {
      ...this.esp32,
      online: payload.status ? payload.status.toLowerCase() !== "offline" : true,
      deviceId: payload.deviceId || this.esp32.deviceId,
      ledState: ledLabel,
      lastHeartbeatAt: now,
      rssi: typeof payload.rssi === "number" ? payload.rssi : this.esp32.rssi,
      uptimeSec:
        typeof payload.uptimeSec === "number"
          ? payload.uptimeSec
          : this.esp32.uptimeSec,
      volume: typeof payload.volume === "number" ? payload.volume : this.esp32.volume,
    };

    this.hooks.onEsp32Update?.(this.getEsp32State());
    void this.influx.writeEsp32Status(this.esp32, now);
  }

  private handleEsp32Ack(payload: Esp32AckPayload): void {
    const now = Date.now();
    const sentAt = this.lastCommandSentAt.get(payload.command);
    const measuredLatency =
      typeof payload.latencyMs === "number"
        ? payload.latencyMs
        : sentAt !== undefined
          ? Math.max(0, now - sentAt)
          : null;

    this.esp32 = {
      ...this.esp32,
      online: true,
      lastHeartbeatAt: now,
      lastAckCommand: payload.command,
      lastAckLatencyMs: measuredLatency,
    };

    const matchingEvent = this.events.find(
      (ev) => ev.esp32Command === payload.command && !ev.ackReceived,
    );
    if (matchingEvent) {
      matchingEvent.ackReceived = true;
      if (measuredLatency !== null) {
        matchingEvent.ackLatencyMs = measuredLatency;
      }
      this.hooks.onGestureEvent?.(matchingEvent);
    }

    this.hooks.onEsp32Update?.(this.getEsp32State());
    if (measuredLatency !== null) {
      void this.influx.writeEsp32Ack(payload.command, measuredLatency, now);
    }
  }

  startWatchdog(): void {
    if (this.heartbeatWatchdog) return;
    this.heartbeatWatchdog = setInterval(() => {
      if (
        this.esp32.online &&
        this.esp32.lastHeartbeatAt !== null &&
        Date.now() - this.esp32.lastHeartbeatAt > HEARTBEAT_TIMEOUT_MS
      ) {
        this.esp32 = { ...this.esp32, online: false };
        this.hooks.onEsp32Update?.(this.getEsp32State());
        void this.influx.writeEsp32Status(this.esp32);
      }
    }, 10_000);
  }

  stopWatchdog(): void {
    if (this.heartbeatWatchdog) {
      clearInterval(this.heartbeatWatchdog);
      this.heartbeatWatchdog = null;
    }
  }

  getHealth(): ServiceHealth {
    return {
      mqttConnected: this.mqtt.isConnected(),
      mqttUrl: this.config.mqttUrl,
      mqttTopicPrefix: this.config.mqttTopicPrefix,
      pipelineOnline: this.pipelineOnline,
      pipelineStatusUpdatedAt: this.pipelineStatusUpdatedAt,
      spotifyConnected: this.spotify.isConnected(),
      influxConnected: this.influx.isConnected(),
      weatherConfigured: this.weather.isConfigured(),
      llmProvider: this.llm.resolveActiveProvider(),
      armedMode: this.armedMode,
    };
  }

  getEsp32State(): Esp32State {
    return { ...this.esp32 };
  }

  getSnapshot(): SystemSnapshot {
    return {
      health: this.getHealth(),
      config: {
        confidenceThreshold: this.confidenceThreshold,
        gestureBufferSize: this.config.gestureBufferSize,
        debounceMs: this.config.debounceMs,
      },
      weather: this.weather.getState(),
      spotify: this.spotify.getPlaybackState(),
      esp32: this.getEsp32State(),
      gestureBuffer: [...this.gestureBuffer],
      recentCommands: [...this.recentCommands],
      lastLlmTrace: this.lastLlmTrace ? { ...this.lastLlmTrace } : null,
      events: [...this.events],
      stats: {
        ...this.stats,
        gestureCounts: { ...this.stats.gestureCounts },
      },
    };
  }

  setConfidenceThreshold(next: number): number {
    const clamped = Math.min(0.99, Math.max(0.05, Number(next.toFixed(2))));
    this.confidenceThreshold = clamped;
    this.hooks.onConfigUpdate?.({
      confidenceThreshold: this.confidenceThreshold,
      gestureBufferSize: this.config.gestureBufferSize,
      debounceMs: this.config.debounceMs,
    });
    return this.confidenceThreshold;
  }

  clearBuffer(): void {
    this.gestureBuffer.length = 0;
    this.hooks.onBufferUpdate?.([...this.gestureBuffer], [...this.recentCommands]);
  }

  toggleArmedMode(): boolean {
    this.armedMode = !this.armedMode;
    this.hooks.onHealthUpdate?.(this.getHealth());
    return this.armedMode;
  }

  async triggerGestureViaBusOrDirect(
    gesture: string,
    confidence: number,
    bypassDebounce = false,
  ): Promise<{ routedViaMqtt: boolean; event: GestureEvent | null }> {
    const payload: DetectedGesturePayload = {
      label: gesture,
      confidence,
      timestamp: Date.now(),
    };

    const event = await this.handleDetectedGesture(payload, bypassDebounce);
    return { routedViaMqtt: false, event };
  }

  async handleDetectedGesture(
    input: DetectedGesturePayload,
    bypassDebounce = false,
  ): Promise<GestureEvent> {
    const startedAt = Date.now();
    const rawGesture = (input.label ?? input.gesture ?? "unknown").trim().toLowerCase();
    const cleanGesture = rawGesture || "unknown";
    const confidence = Math.min(1, Math.max(0, input.confidence));
    const eventTimestamp = normalizeTimestampToMs(input.timestamp);
    const currentWeather = this.weather.getState();
    const trackContext = this.spotify.getCurrentlyPlayingLabel();

    const isHighConfidenceKnown =
      isKnownGesture(cleanGesture) && confidence >= this.confidenceThreshold;

    if (isHighConfidenceKnown && !bypassDebounce) {
      const mapping = GESTURE_ACTION_MAP[cleanGesture];
      const cooldownMs = mapping.isToggle
        ? Math.max(this.config.debounceMs, this.config.toggleCooldownMs)
        : this.config.debounceMs;
      const lastAt = this.lastGestureAt.get(cleanGesture);
      if (cooldownMs > 0 && lastAt !== undefined && startedAt - lastAt < cooldownMs) {
        return {
          id: crypto.randomUUID(),
          timestamp: eventTimestamp,
          gesture: cleanGesture,
          confidence,
          action: "debounced",
          esp32Command: this.esp32.lastCommand ?? "PAUSE",
          ...(this.esp32.ledColor ? { ledColor: this.esp32.ledColor } : {}),
          source: "model",
          weatherCondition: currentWeather.condition,
          trackContext,
          latencyMs: Date.now() - startedAt,
          debounced: true,
          ackReceived: false,
        };
      }
    }

    let action: SpotifyAction;
    let source: "model" | "llm";
    let ledColor: string;
    let llmTrace: LLMInferenceTrace | undefined;

    if (isHighConfidenceKnown) {
      this.lastGestureAt.set(cleanGesture, startedAt);
      const mapping = GESTURE_ACTION_MAP[cleanGesture];
      action = mapping.action;
      ledColor = mapping.ledColor;
      source = "model";
    } else {
      this.pushGestureBuffer(cleanGesture);
      llmTrace = await this.llm.inferIntent({
        gestureSequence: [...this.gestureBuffer],
        currentlyPlaying: trackContext,
        weather: currentWeather,
        recentCommands: [...this.recentCommands],
      });
      this.lastLlmTrace = llmTrace;
      action = llmTrace.parsedAction as SpotifyAction;
      ledColor = "cyan";
      source = "llm";
    }

    if (action === "alert") {
      this.armedMode = !this.armedMode;
      this.hooks.onHealthUpdate?.(this.getHealth());
    }

    let playbackAfter: SpotifyPlaybackState;
    this.suppressExternalSync += 1;
    try {
      playbackAfter = await this.spotify.executeAction(action);
    } finally {
      this.suppressExternalSync -= 1;
    }
    this.recordPlaybackBaseline(playbackAfter);

    const esp32Command = resolveEsp32Command(
      action,
      source,
      playbackAfter.isPlaying,
    );

    this.pushRecentCommand(action);
    this.hooks.onBufferUpdate?.([...this.gestureBuffer], [...this.recentCommands]);

    this.lastCommandSentAt.set(esp32Command, Date.now());
    this.mqtt.publishCommand({
      command: esp32Command,
      action,
      source,
      gesture: cleanGesture,
      ledColor,
      volume: playbackAfter.volumePercent,
      armed: this.armedMode,
      timestamp: Date.now(),
    });

    this.esp32 = {
      ...this.esp32,
      lastCommand: esp32Command,
      ledState: cleanGesture,
      ledColor,
      volume: playbackAfter.volumePercent,
    };
    this.hooks.onEsp32Update?.(this.getEsp32State());

    const event: GestureEvent = {
      id: crypto.randomUUID(),
      timestamp: eventTimestamp,
      gesture: cleanGesture,
      confidence,
      action,
      esp32Command,
      ledColor,
      source,
      weatherCondition: currentWeather.condition,
      trackContext,
      latencyMs: Date.now() - startedAt,
      debounced: false,
      ackReceived: false,
      ...(llmTrace ? { llmTrace } : {}),
    };

    this.recordEvent(event);
    void this.influx.writeGestureEvent(event);
    return event;
  }

  async executeManualAction(
    action: SpotifyAction,
    source: "manual" | "llm" = "manual",
  ): Promise<GestureEvent> {
    const startedAt = Date.now();
    const currentWeather = this.weather.getState();
    const trackContext = this.spotify.getCurrentlyPlayingLabel();

    if (action === "alert") {
      this.armedMode = !this.armedMode;
      this.hooks.onHealthUpdate?.(this.getHealth());
    }

    let playbackAfter: SpotifyPlaybackState;
    this.suppressExternalSync += 1;
    try {
      playbackAfter = await this.spotify.executeAction(action);
    } finally {
      this.suppressExternalSync -= 1;
    }
    this.recordPlaybackBaseline(playbackAfter);

    const esp32Command = resolveEsp32Command(
      action,
      source,
      playbackAfter.isPlaying,
    );

    this.pushRecentCommand(action);
    this.hooks.onBufferUpdate?.([...this.gestureBuffer], [...this.recentCommands]);

    this.lastCommandSentAt.set(esp32Command, Date.now());
    this.mqtt.publishCommand({
      command: esp32Command,
      action,
      source,
      volume: playbackAfter.volumePercent,
      armed: this.armedMode,
      timestamp: Date.now(),
    });

    this.esp32 = {
      ...this.esp32,
      lastCommand: esp32Command,
      ledState: esp32Command,
      ledColor: source === "llm" ? "cyan" : null,
      volume: playbackAfter.volumePercent,
    };
    this.hooks.onEsp32Update?.(this.getEsp32State());

    const event: GestureEvent = {
      id: crypto.randomUUID(),
      timestamp: Date.now(),
      gesture: source === "llm" ? `chat:${action}` : `manual:${action}`,
      confidence: 1,
      action,
      esp32Command,
      ...(source === "llm" ? { ledColor: "cyan" } : {}),
      source,
      weatherCondition: currentWeather.condition,
      trackContext,
      latencyMs: Date.now() - startedAt,
      debounced: false,
      ackReceived: false,
    };

    this.recordEvent(event);
    void this.influx.writeGestureEvent(event);
    return event;
  }

  private recordPlaybackBaseline(playback: SpotifyPlaybackState): void {
    this.lastSyncedPlayback = {
      initialized: true,
      isPlaying: playback.isPlaying,
      volumePercent: playback.volumePercent,
      trackName: playback.trackName,
    };
  }

  private handleExternalSpotifyStateChange(playback: SpotifyPlaybackState): void {
    if (this.suppressExternalSync > 0) return;

    if (!this.lastSyncedPlayback.initialized) {
      this.recordPlaybackBaseline(playback);
      this.esp32 = {
        ...this.esp32,
        volume: playback.volumePercent,
        ...(this.esp32.lastCommand === null
          ? {
              lastCommand: playback.isPlaying ? "PLAY" : "PAUSE",
              ledState: playback.isPlaying ? "PLAY" : "PAUSE",
            }
          : {}),
      };
      this.hooks.onEsp32Update?.(this.getEsp32State());
      return;
    }

    const prev = this.lastSyncedPlayback;
    let detectedCmd: "PLAY" | "PAUSE" | "VOLUME_UP" | "VOLUME_DOWN" | "NEXT" | null = null;
    let detectedAction = "";

    if (playback.isPlaying !== prev.isPlaying) {
      detectedCmd = playback.isPlaying ? "PLAY" : "PAUSE";
      detectedAction = playback.isPlaying ? "play" : "pause";
    } else if (playback.volumePercent !== prev.volumePercent) {
      detectedCmd =
        playback.volumePercent > prev.volumePercent ? "VOLUME_UP" : "VOLUME_DOWN";
      detectedAction =
        playback.volumePercent > prev.volumePercent ? "volume_up" : "volume_down";
    } else if (playback.trackName && playback.trackName !== prev.trackName) {
      detectedCmd = "NEXT";
      detectedAction = "next";
    }

    this.recordPlaybackBaseline(playback);

    if (detectedCmd) {
      this.lastCommandSentAt.set(detectedCmd, Date.now());
      this.mqtt.publishCommand({
        command: detectedCmd,
        action: detectedAction,
        source: "manual",
        volume: playback.volumePercent,
        armed: this.armedMode,
        timestamp: Date.now(),
      });
      this.esp32 = {
        ...this.esp32,
        lastCommand: detectedCmd,
        ledState: detectedCmd,
        ledColor: null,
        volume: playback.volumePercent,
      };
      this.hooks.onEsp32Update?.(this.getEsp32State());
    }
  }

  private pushGestureBuffer(gesture: string): void {
    this.gestureBuffer.push(gesture);
    while (this.gestureBuffer.length > this.config.gestureBufferSize) {
      this.gestureBuffer.shift();
    }
  }

  private pushRecentCommand(action: string): void {
    this.recentCommands.push(action);
    while (this.recentCommands.length > 5) {
      this.recentCommands.shift();
    }
  }

  private recordEvent(event: GestureEvent): void {
    this.events.unshift(event);
    if (this.events.length > MAX_EVENT_HISTORY) {
      this.events.length = MAX_EVENT_HISTORY;
    }

    this.stats.totalEvents += 1;
    if (event.source === "model") this.stats.modelCount += 1;
    else if (event.source === "llm") this.stats.llmCount += 1;
    else this.stats.manualCount += 1;

    this.confidenceSum += event.confidence;
    this.stats.averageConfidence = Number(
      (this.confidenceSum / this.stats.totalEvents).toFixed(3),
    );
    this.stats.gestureCounts[event.gesture] =
      (this.stats.gestureCounts[event.gesture] ?? 0) + 1;

    this.hooks.onGestureEvent?.(event);
    this.hooks.onStatsUpdate?.({
      ...this.stats,
      gestureCounts: { ...this.stats.gestureCounts },
    });
  }

  private safeJsonParse<T>(buf: Buffer): T | null {
    try {
      return JSON.parse(buf.toString("utf8")) as T;
    } catch {
      return null;
    }
  }
}
