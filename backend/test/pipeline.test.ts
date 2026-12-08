import assert from "node:assert/strict";
import test from "node:test";
import { WebSocket } from "ws";
import { loadConfig } from "../src/config.js";
import { createAppRuntime } from "../src/index.js";
import type { GestureEvent, WsServerMessage } from "../src/interfaces/events.js";
import {
  formatEsp32AckLine,
  formatEsp32StatusLine,
  formatGestureEventLine,
} from "../src/services/influxService.js";
import {
  normalizeTimestampToMs,
} from "../src/services/gestureProcessor.js";
import { LlmService, parseLlmAction } from "../src/services/llmService.js";
import { mqttTopicMatches } from "../src/services/mqttService.js";
import { generatePkcePair } from "../src/services/spotifyService.js";

test("parseLlmAction extracts exact and noisy LLM responses", () => {
  assert.equal(parseLlmAction("next"), "next");
  assert.equal(parseLlmAction("  playlist:focus  "), "playlist:focus");
  assert.equal(
    parseLlmAction("Based on the rainy weather, I recommend `playlist:focus`."),
    "playlist:focus",
  );
  assert.equal(parseLlmAction("Command: VOLUME_UP!"), "volume_up");
  assert.equal(parseLlmAction("completely unrelated text"), null);
});

test("mqttTopicMatches supports # and + MQTT topic wildcards", () => {
  assert.equal(mqttTopicMatches("rishir/gesture/#", "rishir/gesture"), true);
  assert.equal(mqttTopicMatches("rishir/gesture/#", "rishir/gesture/status"), true);
  assert.equal(mqttTopicMatches("rishir/esp32/#", "rishir/esp32/rssi"), true);
  assert.equal(mqttTopicMatches("rishir/esp32/+", "rishir/esp32/temp"), true);
  assert.equal(mqttTopicMatches("rishir/gesture/#", "rishir/esp32/status"), false);
});

test("normalizeTimestampToMs converts Unix epoch seconds to milliseconds", () => {
  assert.equal(normalizeTimestampToMs(1796608004.703692), 1796608004704);
  assert.equal(normalizeTimestampToMs(1796608004704), 1796608004704);
});

test("LlmService builds doc-compliant prompt and context-aware heuristic fallback", async () => {
  const config = { ...loadConfig(), llmProvider: "mock" as const };
  const llm = new LlmService(config);

  const trace = await llm.inferIntent({
    gestureSequence: ["point_up", "swipe_right", "hold_palm"],
    currentlyPlaying: "lo-fi playlist",
    weather: {
      city: "Los Angeles,US",
      condition: "Rain",
      description: "light rain",
      tempF: 58,
      icon: "10d",
      source: "override",
      updatedAt: Date.now(),
    },
    recentCommands: ["volume_up"],
  });

  assert.equal(trace.parsedAction, "playlist:focus");
  assert.match(trace.userPrompt, /Gesture sequence: \[point_up, swipe_right, hold_palm\]/);
  assert.match(trace.userPrompt, /Weather: rain, 58°F/);
  assert.match(trace.userPrompt, /playlist:focus, playlist:party, playlist:sleep/);
});

test("Influx line protocol formatters escape tags and encode fields accurately", () => {
  const event: GestureEvent = {
    id: "ev-1",
    timestamp: 1700000000123,
    gesture: "thumb_right",
    confidence: 0.945,
    action: "next",
    esp32Command: "NEXT",
    ledColor: "blue",
    source: "model",
    weatherCondition: "Light Rain",
    trackContext: 'Track "One"',
    latencyMs: 12,
    debounced: false,
    ackReceived: false,
  };

  const line = formatGestureEventLine(event);
  assert.match(
    line,
    /^gesture_events,gesture=thumb_right,action=next,source=model,weather_condition=Light\\ Rain confidence=0\.945,latency_ms=12i,esp32_command="NEXT",track_context="Track \\"One\\"" 1700000000123$/,
  );

  const statusLine = formatEsp32StatusLine(
    {
      online: true,
      deviceId: "rishir-esp32",
      ip: "172.20.10.3",
      tempC: 27.2,
      ledState: "thumbs_up",
      ledColor: "green",
      lastCommand: "LIKED",
      lastAckCommand: null,
      lastAckLatencyMs: null,
      lastHeartbeatAt: 1700000000500,
      rssi: -40,
      uptimeSec: 66,
      volume: 50,
      lastButtonPressedAt: null,
    },
    1700000000500,
  );
  assert.equal(
    statusLine,
    "esp32_status,device_id=rishir-esp32,led_state=thumbs_up online=1i,rssi=-40i,uptime_s=66i 1700000000500",
  );

  assert.equal(
    formatEsp32AckLine("NEXT", 18, 1700000000600),
    "esp32_ack,command=NEXT latency_ms=18i 1700000000600",
  );
});

test("PKCE generator creates valid URL-safe verifier and SHA-256 challenge", () => {
  const { codeVerifier, codeChallenge } = generatePkcePair();
  assert.ok(codeVerifier.length >= 43);
  assert.ok(/^[A-Za-z0-9_-]+$/.test(codeVerifier));
  assert.ok(/^[A-Za-z0-9_-]+$/.test(codeChallenge));
  assert.notEqual(codeVerifier, codeChallenge);
});

test("GestureProcessor handles rishir gesture labels, debouncing, and 5-gesture LLM buffer", async () => {
  const runtime = createAppRuntime({
    port: 0,
    mqttUrl: "mqtt://127.0.0.1:19999",
    influxToken: "",
    openWeatherApiKey: "",
    llmProvider: "mock",
    debounceMs: 2000,
    toggleCooldownMs: 4000,
    confidenceThreshold: 0.7,
    gestureBufferSize: 5,
  });

  try {
    // 1. High-confidence known gesture -> model
    const first = await runtime.processor.handleDetectedGesture({
      label: "thumb_right",
      confidence: 0.9789,
      timestamp: 1796608006.003696,
    });
    assert.equal(first.source, "model");
    assert.equal(first.action, "next");
    assert.equal(first.esp32Command, "NEXT");
    assert.equal(first.ledColor, "blue");
    assert.equal(first.timestamp, 1796608006004);
    assert.equal(first.debounced, false);

    // 2. Immediate repeat within debounce window -> debounced
    const duplicate = await runtime.processor.handleDetectedGesture({
      label: "thumb_right",
      confidence: 0.95,
    });
    assert.equal(duplicate.debounced, true);
    assert.equal(duplicate.action, "debounced");

    // 3. Low-confidence gestures -> buffered (max 5) + routed to LLM
    runtime.weather.setOverride("Rain", 58);
    const ambiguousLabels = ["g1", "g2", "g3", "g4", "g5", "hold_palm"];
    let lastLlmEvent: GestureEvent | null = null;
    for (const label of ambiguousLabels) {
      lastLlmEvent = await runtime.processor.handleDetectedGesture({
        label,
        confidence: 0.38,
      });
    }

    assert.ok(lastLlmEvent);
    assert.equal(lastLlmEvent.source, "llm");
    assert.equal(lastLlmEvent.esp32Command, "LLM_INFERRED");
    assert.equal(lastLlmEvent.ledColor, "cyan");

    const snap = runtime.processor.getSnapshot();
    assert.deepEqual(snap.gestureBuffer, ["g2", "g3", "g4", "g5", "hold_palm"]);
    assert.equal(snap.stats.modelCount, 1);
    assert.equal(snap.stats.llmCount, 6);
  } finally {
    await runtime.stop();
  }
});

test("MQTT handlers drop QoS 1 duplicates, invalid payloads, and ingest rishir status + esp32 telemetry", async () => {
  const registered: Array<{
    topic: string;
    callback: (topic: string, payload: Buffer, retain?: boolean) => void | Promise<void>;
  }> = [];

  const runtime = createAppRuntime({
    port: 0,
    mqttUrl: "mqtt://127.0.0.1:19999",
    mqttTopicPrefix: "rishir",
    influxToken: "",
    openWeatherApiKey: "",
    llmProvider: "mock",
    debounceMs: 0,
  });

  // Spy on registered MQTT listeners and published ESP32 commands
  const publishedCommands: Array<Record<string, unknown>> = [];
  runtime.mqtt.publishCommand = (cmd) => {
    publishedCommands.push(cmd as unknown as Record<string, unknown>);
    return true;
  };
  const origRegister = runtime.mqtt.registerListener.bind(runtime.mqtt);
  runtime.mqtt.registerListener = (listener) => {
    registered.push(listener);
    origRegister(listener);
  };
  runtime.processor.registerMqttHandlers();

  const gestureListener = registered.find((l) => l.topic === "rishir/gesture/#");
  const esp32Listener = registered.find((l) => l.topic === "rishir/esp32/#");
  assert.ok(gestureListener);
  assert.ok(esp32Listener);

  try {
    // Retained pipeline status -> online
    await gestureListener.callback("rishir/gesture/status", Buffer.from("online"), true);
    assert.equal(runtime.processor.getHealth().pipelineOnline, true);

    // ESP32 JSON heartbeat on rishir/gesture/status -> esp32 online + ledState
    await gestureListener.callback(
      "rishir/gesture/status",
      Buffer.from(
        JSON.stringify({ status: "online", pcb_led: false, rgb_led: false, led: false, volume: 50 }),
      ),
    );
    assert.equal(runtime.processor.getEsp32State().online, true);

    // Invalid JSON and unknown label on public broker -> ignored
    await gestureListener.callback("rishir/gesture", Buffer.from("not json"));
    await gestureListener.callback(
      "rishir/gesture",
      Buffer.from(JSON.stringify({ label: "not_our_gesture", confidence: 0.99, timestamp: 1796608001 })),
    );
    assert.equal(runtime.processor.getSnapshot().stats.totalEvents, 0);

    // Valid gesture + exact QoS 1 duplicate (same label + timestamp) -> processed once
    const msg = Buffer.from(
      JSON.stringify({ label: "thumbs_up", confidence: 0.9974, timestamp: 1796608004.703692 }),
    );
    await gestureListener.callback("rishir/gesture", msg);
    await gestureListener.callback("rishir/gesture", msg);

    const snap = runtime.processor.getSnapshot();
    assert.equal(snap.stats.totalEvents, 1);
    assert.equal(snap.events[0]?.gesture, "thumbs_up");
    assert.equal(snap.events[0]?.action, "liked");
    assert.equal(snap.events[0]?.ledColor, "green");

    // Verify volume gestures map to VOLUME_UP / VOLUME_DOWN per ESP32 firmware
    await gestureListener.callback(
      "rishir/gesture",
      Buffer.from(JSON.stringify({ label: "one_finger_up", confidence: 0.96, timestamp: 1796608010 })),
    );
    assert.equal(publishedCommands[1]?.command, "VOLUME_UP");

    // Verify backend published event change to ESP32 command topic and handles rishir/gesture/ack
    assert.equal(publishedCommands.length, 2);
    assert.equal(publishedCommands[0]?.command, "LIKED");
    assert.equal(publishedCommands[0]?.action, "liked");
    await gestureListener.callback(
      "rishir/gesture/ack",
      Buffer.from(JSON.stringify({ command: "LIKED", status: "completed" })),
    );
    assert.equal(runtime.processor.getSnapshot().events[1]?.ackReceived, true);

    // ESP32 Lab 4 telemetry topics
    await esp32Listener.callback("rishir/esp32/status", Buffer.from("online"));
    await esp32Listener.callback("rishir/esp32/ip", Buffer.from("172.20.10.3"));
    await esp32Listener.callback("rishir/esp32/temp", Buffer.from("27.2"));
    await esp32Listener.callback("rishir/esp32/rssi", Buffer.from("-40"));
    await esp32Listener.callback("rishir/esp32/uptime", Buffer.from("66467"));

    const esp32 = runtime.processor.getEsp32State();
    assert.equal(esp32.online, true);
    assert.equal(esp32.ip, "172.20.10.3");
    assert.equal(esp32.tempC, 27.2);
    assert.equal(esp32.rssi, -40);
    assert.equal(esp32.uptimeSec, 66);
  } finally {
    await runtime.stop();
  }
});

test("Full HTTP + WebSocket end-to-end flow serves dashboard and streams live gesture events", async () => {
  const runtime = createAppRuntime({
    port: 0,
    host: "127.0.0.1",
    mqttUrl: "mqtt://127.0.0.1:19999",
    influxToken: "",
    openWeatherApiKey: "",
    llmProvider: "mock",
  });

  runtime.mqtt.connect = async () => {};

  await runtime.start();

  try {
    const address = runtime.server.address();
    assert.ok(address && typeof address !== "string");
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const wsUrl = `ws://127.0.0.1:${address.port}/ws`;

    const ws = new WebSocket(wsUrl);
    const messages: WsServerMessage[] = [];

    await new Promise<void>((resolve, reject) => {
      ws.on("error", reject);
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8")) as WsServerMessage;
        messages.push(msg);
        if (msg.type === "init") resolve();
      });
    });

    assert.equal(messages[0]?.type, "init");

    const [htmlRes, healthRes] = await Promise.all([
      fetch(`${baseUrl}/`),
      fetch(`${baseUrl}/api/health`),
    ]);
    assert.equal(htmlRes.status, 200);
    assert.match(await htmlRes.text(), /GestureSync/);
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as { ok: boolean; llmProvider: string };
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.llmProvider, "mock");

    const eventPromise = new Promise<GestureEvent>((resolve) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8")) as WsServerMessage;
        if (msg.type === "gesture_event") resolve(msg.data);
      });
    });

    const simRes = await fetch(`${baseUrl}/api/simulate/gesture`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ gesture: "thumbs_up", confidence: 0.96 }),
    });
    assert.equal(simRes.status, 200);

    const streamedEvent = await eventPromise;
    assert.equal(streamedEvent.gesture, "thumbs_up");
    assert.equal(streamedEvent.action, "liked");
    assert.equal(streamedEvent.esp32Command, "LIKED");

    ws.close();
  } finally {
    await runtime.stop();
  }
});
