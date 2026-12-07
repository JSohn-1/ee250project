import crypto from "node:crypto";
import type { AppConfig } from "../config.js";
import type {
  Esp32State,
  GestureEvent,
  LLMInferenceTrace,
  ServiceHealth,
  SystemSnapshot,
  SystemStats,
} from "../interfaces/events.js";
import {
  GESTURE_ACTION_MAP,
  isKnownGesture,
  resolveEsp32Command,
  type SpotifyAction,
} from "../interfaces/gesture.js";
import {
  MQTT_TOPICS,
  type DetectedGesturePayload,
  type Esp32AckPayload,
  type Esp32StatusPayload,
} from "../interfaces/mqtt.js";
import type { InfluxService } from "./influxService.js";
import type { LlmService } from "./llmService.js";
import type { MqttService } from "./mqttService.js";
import type { SpotifyService } from "./spotifyService.js";
import type { WeatherService } from "./weatherService.js";

const MAX_EVENT_HISTORY = 200;
const HEARTBEAT_TIMEOUT_MS = 65_000;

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
  private confidenceThreshold: number;
  private lastAcceptedGesture: { gesture: string; at: number } | null = null;
  private lastCommandSentAt = new Map<string, number>();
  private heartbeatWatchdog: NodeJS.Timeout | null = null;

  private esp32: Esp32State = {
    online: false,
    deviceId: "esp32-s3-devkitc-1",
    ledState: "IDLE",
    lastCommand: null,
    lastAckCommand: null,
    lastAckLatencyMs: null,
    lastHeartbeatAt: null,
    rssi: null,
    uptimeSec: null,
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
    this.mqtt.registerListener({
      topic: MQTT_TOPICS.DETECTED,
      qos: 0,
      callback: (_topic, payload) => {
        const parsed = this.safeJsonParse<DetectedGesturePayload>(payload);
        if (!parsed || typeof parsed.gesture !== "string") {
          console.warn("[GestureProcessor] Invalid gestures/detected payload");
          return;
        }
        const confidence =
          typeof parsed.confidence === "number" && Number.isFinite(parsed.confidence)
            ? Math.min(1, Math.max(0, parsed.confidence))
            : 0;
        return this.handleDetectedGesture({
          gesture: parsed.gesture,
          confidence,
          ...(parsed.timestamp !== undefined ? { timestamp: parsed.timestamp } : {}),
        }).then(() => undefined);
      },
    });

    this.mqtt.registerListener({
      topic: MQTT_TOPICS.STATUS,
      qos: 0,
      callback: (_topic, payload) => {
        const parsed = this.safeJsonParse<Esp32StatusPayload>(payload);
        if (!parsed) return;
        this.handleEsp32Status(parsed);
      },
    });

    this.mqtt.registerListener({
      topic: MQTT_TOPICS.ACK,
      qos: 1,
      callback: (_topic, payload) => {
        const parsed = this.safeJsonParse<Esp32AckPayload>(payload);
        if (!parsed || typeof parsed.command !== "string") return;
        this.handleEsp32Ack(parsed);
      },
    });

    this.mqtt.onConnectionChange(() => {
      this.hooks.onHealthUpdate?.(this.getHealth());
    });

    this.influx.onStatusChange(() => {
      this.hooks.onHealthUpdate?.(this.getHealth());
    });

    this.spotify.onStateChange(() => {
      this.hooks.onHealthUpdate?.(this.getHealth());
    });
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
      gesture,
      confidence,
      timestamp: Date.now(),
    };

    if (!bypassDebounce && this.mqtt.isConnected()) {
      const published = this.mqtt.publishDetectedGesture(payload);
      if (published) {
        return { routedViaMqtt: true, event: null };
      }
    }

    const event = await this.handleDetectedGesture(payload, bypassDebounce);
    return { routedViaMqtt: false, event };
  }

  async handleDetectedGesture(
    input: DetectedGesturePayload,
    bypassDebounce = false,
  ): Promise<GestureEvent> {
    const startedAt = Date.now();
    const cleanGesture = input.gesture.trim().toLowerCase() || "unknown";
    const confidence = Math.min(1, Math.max(0, input.confidence));
    const eventTimestamp = input.timestamp ?? startedAt;
    const currentWeather = this.weather.getState();
    const trackContext = this.spotify.getCurrentlyPlayingLabel();

    const isHighConfidenceKnown =
      isKnownGesture(cleanGesture) && confidence >= this.confidenceThreshold;

    if (
      !bypassDebounce &&
      isHighConfidenceKnown &&
      this.config.debounceMs > 0 &&
      this.lastAcceptedGesture &&
      this.lastAcceptedGesture.gesture === cleanGesture &&
      startedAt - this.lastAcceptedGesture.at < this.config.debounceMs
    ) {
      return {
        id: crypto.randomUUID(),
        timestamp: eventTimestamp,
        gesture: cleanGesture,
        confidence,
        action: "debounced",
        esp32Command: this.esp32.lastCommand ?? "PAUSE",
        source: "model",
        weatherCondition: currentWeather.condition,
        trackContext,
        latencyMs: Date.now() - startedAt,
        debounced: true,
        ackReceived: false,
      };
    }

    let action: SpotifyAction;
    let source: "model" | "llm";
    let llmTrace: LLMInferenceTrace | undefined;

    if (isHighConfidenceKnown) {
      this.lastAcceptedGesture = { gesture: cleanGesture, at: startedAt };
      action = GESTURE_ACTION_MAP[cleanGesture].action;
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
      source = "llm";
    }

    if (action === "alert") {
      this.armedMode = !this.armedMode;
      this.hooks.onHealthUpdate?.(this.getHealth());
    }

    const playbackAfter = await this.spotify.executeAction(action);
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
      volume: playbackAfter.volumePercent,
      armed: this.armedMode,
      timestamp: Date.now(),
    });

    this.esp32 = {
      ...this.esp32,
      lastCommand: esp32Command,
      ledState: esp32Command,
    };
    this.hooks.onEsp32Update?.(this.getEsp32State());

    const event: GestureEvent = {
      id: crypto.randomUUID(),
      timestamp: eventTimestamp,
      gesture: cleanGesture,
      confidence,
      action,
      esp32Command,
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

  async executeManualAction(action: SpotifyAction): Promise<GestureEvent> {
    const startedAt = Date.now();
    const currentWeather = this.weather.getState();
    const trackContext = this.spotify.getCurrentlyPlayingLabel();

    if (action === "alert") {
      this.armedMode = !this.armedMode;
      this.hooks.onHealthUpdate?.(this.getHealth());
    }

    const playbackAfter = await this.spotify.executeAction(action);
    const esp32Command = resolveEsp32Command(
      action,
      "manual",
      playbackAfter.isPlaying,
    );

    this.pushRecentCommand(action);
    this.hooks.onBufferUpdate?.([...this.gestureBuffer], [...this.recentCommands]);

    this.lastCommandSentAt.set(esp32Command, Date.now());
    this.mqtt.publishCommand({
      command: esp32Command,
      action,
      source: "manual",
      volume: playbackAfter.volumePercent,
      armed: this.armedMode,
      timestamp: Date.now(),
    });

    this.esp32 = {
      ...this.esp32,
      lastCommand: esp32Command,
      ledState: esp32Command,
    };
    this.hooks.onEsp32Update?.(this.getEsp32State());

    const event: GestureEvent = {
      id: crypto.randomUUID(),
      timestamp: Date.now(),
      gesture: `manual:${action}`,
      confidence: 1,
      action,
      esp32Command,
      source: "manual",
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

  private handleEsp32Status(payload: Esp32StatusPayload): void {
    const now = Date.now();
    this.esp32 = {
      ...this.esp32,
      online: payload.status ? payload.status.toLowerCase() !== "offline" : true,
      deviceId: payload.deviceId || this.esp32.deviceId,
      ledState: payload.ledState || this.esp32.ledState,
      lastHeartbeatAt: now,
      rssi: typeof payload.rssi === "number" ? payload.rssi : this.esp32.rssi,
      uptimeSec:
        typeof payload.uptimeSec === "number"
          ? payload.uptimeSec
          : this.esp32.uptimeSec,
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
