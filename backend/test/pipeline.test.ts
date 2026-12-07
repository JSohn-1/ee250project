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
import { LlmService, parseLlmAction } from "../src/services/llmService.js";
import { generatePkcePair } from "../src/services/spotifyService.js";

test("parseLlmAction extracts exact and noisy LLM responses", () => {
  assert.equal(parseLlmAction("next"), "next");
  assert.equal(parseLlmAction("  playlist:focus  "), "playlist:focus");
  assert.equal(
    parseLlmAction("Based on the rainy weather, I recommend `playlist:focus`."),
    "playlist:focus",
  );
  assert.equal(
    parseLlmAction("Command: VOLUME_UP!"),
    "volume_up",
  );
  assert.equal(parseLlmAction("completely unrelated text"), null);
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
    gesture: "swipe_right",
    confidence: 0.945,
    action: "next",
    esp32Command: "NEXT",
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
    /^gesture_events,gesture=swipe_right,action=next,source=model,weather_condition=Light\\ Rain confidence=0\.945,latency_ms=12i,esp32_command="NEXT",track_context="Track \\"One\\"" 1700000000123$/,
  );

  const statusLine = formatEsp32StatusLine(
    {
      online: true,
      deviceId: "esp32-s3",
      ledState: "LIKED",
      lastCommand: "LIKED",
      lastAckCommand: null,
      lastAckLatencyMs: null,
      lastHeartbeatAt: 1700000000500,
      rssi: -52,
      uptimeSec: 120,
    },
    1700000000500,
  );
  assert.equal(
    statusLine,
    "esp32_status,device_id=esp32-s3,led_state=LIKED online=1i,rssi=-52i,uptime_s=120i 1700000000500",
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

test("GestureProcessor handles model gestures, debouncing, and 5-gesture LLM buffer", async () => {
  const runtime = createAppRuntime({
    port: 0,
    mqttUrl: "mqtt://127.0.0.1:19999",
    influxToken: "",
    openWeatherApiKey: "",
    llmProvider: "mock",
    debounceMs: 2000,
    confidenceThreshold: 0.7,
    gestureBufferSize: 5,
  });

  try {
    // 1. High-confidence known gesture -> model
    const first = await runtime.processor.handleDetectedGesture({
      gesture: "swipe_right",
      confidence: 0.94,
    });
    assert.equal(first.source, "model");
    assert.equal(first.action, "next");
    assert.equal(first.esp32Command, "NEXT");
    assert.equal(first.debounced, false);

    // 2. Immediate repeat within debounce window -> debounced
    const duplicate = await runtime.processor.handleDetectedGesture({
      gesture: "swipe_right",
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
        gesture: label,
        confidence: 0.38,
      });
    }

    assert.ok(lastLlmEvent);
    assert.equal(lastLlmEvent.source, "llm");
    assert.equal(lastLlmEvent.esp32Command, "LLM_INFERRED");

    const snap = runtime.processor.getSnapshot();
    assert.deepEqual(snap.gestureBuffer, ["g2", "g3", "g4", "g5", "hold_palm"]);
    assert.equal(snap.stats.modelCount, 1);
    assert.equal(snap.stats.llmCount, 6);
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

  // Override mqtt.connect for this test so we don't wait on a closed local port
  runtime.mqtt.connect = async () => {};

  await runtime.start();

  try {
    const address = runtime.server.address();
    assert.ok(address && typeof address !== "string");
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const wsUrl = `ws://127.0.0.1:${address.port}/ws`;

    // Connect WebSocket client and wait for init snapshot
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

    // Verify dashboard HTML and health endpoint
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

    // Trigger gesture over HTTP REST and verify WebSocket broadcast receives gesture_event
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
