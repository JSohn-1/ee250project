# GestureSync — Full-Stack Technical Architecture

This document describes the internal architecture, data flows, protocols, and implementation details of the **GestureSync** full-stack application (`backend/` and `frontend/`).

> **Scope note:** Computer-vision hand landmark extraction and neural-network gesture classification run in `hand-detection/src/pipeline.py`. The Python publisher, TypeScript event-processing backend, ESP32-S3 firmware, external API integrations, and live browser dashboard all communicate through MQTT.

---

## 1. High-Level System Architecture

```mermaid
flowchart LR
    CV["Gesture Pipeline<br/>(OpenCV + MediaPipe + ANN)"] -->|JSON: rishir/gesture<br/>Status: rishir/gesture/status| Broker["MQTT Broker<br/>(broker.hivemq.com:1883)"]
    Broker <-->|Sub: rishir/gesture/#, rishir/esp32/#<br/>Pub: rishir/gesture/command| Backend["Express + TypeScript Backend<br/>(:8080)"]
    Broker -->|Sub: rishir/gesture<br/>Sub: rishir/gesture/status| ESP["ESP32-S3 Node<br/>(WS2812 RGB LED)"]
    ESP -->|rishir/esp32/status| Broker

    Backend <-->|OAuth 2.0 PKCE + REST| Spotify["Spotify Web API"]
    Backend <-->|REST Polling / 30m| Weather["OpenWeatherMap API"]
    Backend <-->|Fallback Inference| LLM["Free LLM API<br/>(Gemini / Groq / OpenRouter / Ollama / Mock)"]
    Backend <-->|WebSocket /ws + REST /api| UI["Vanilla TS Dashboard<br/>(frontend/)"]
```

### Hand-Detection Edge

The host-side detector is implemented in `hand-detection/` and is the only component that reads the webcam:

1. [capture.py](file:///home/proep/code/school/ee250/ee250project/hand-detection/src/capture.py) opens camera `0`, then `1`, and mirrors each frame horizontally. `--camera` selects an index explicitly.
2. [landmarks.py](file:///home/proep/code/school/ee250/ee250project/hand-detection/src/landmarks.py) creates a MediaPipe `HandLandmarker` in video mode. It processes at most one hand and returns 21 landmarks, each with x/y/z coordinates.
3. Landmark coordinates are wrist-relative and scale-normalized using the distance from the wrist to landmark 9 (the middle-finger MCP). The 42 x/y values become the classifier feature vector.
4. [pipeline.py](file:///home/proep/code/school/ee250/ee250project/hand-detection/src/pipeline.py) loads `model.h5`, `label_classes.npy`, `centroids.npy`, and `ood_thresholds.npy`. The network is a dense `42 -> 128 -> 64 -> 8` TensorFlow model with ReLU and dropout.
5. Softmax confidence must meet `0.70` by default. In addition, Euclidean distance from the nearest class centroid must satisfy the calibrated out-of-distribution threshold; otherwise the input is marked unrecognized.
6. A 1.5-second per-gesture cooldown suppresses repeated emissions. `--threshold` and `--cooldown` override the live-inference defaults.
7. [gesture_output.py](file:///home/proep/code/school/ee250/ee250project/hand-detection/src/gesture_output.py) publishes an accepted label, confidence, and Unix timestamp over Paho MQTT.

Training combines 350-target team recordings for `thumb_left` and `thumb_right` with HaGRID landmarks for `open_palm`, `thumbs_up`, `thumb_down`, `one_finger_up`, and `fist`. HaGRID negative gestures provide `not_our_gesture`. The training notebook stratifies 80/20 train/test data and calculates per-class centroid OOD thresholds with the 99th percentile plus a 1.3 margin.

### ESP32-S3 Feedback Edge

The firmware in [hand-detection/esp32/](file:///home/proep/code/school/ee250/ee250project/hand-detection/esp32) is based on ESP-IDF v6.0 and uses:

- NVS for flash initialization
- the station Wi-Fi API with exponential reconnect delays
- the WS2812 RGB LED on GPIO 48 through the RMT peripheral
- `esp-mqtt` for MQTT over TCP
- a 20 ms FreeRTOS task to refresh LED state

On connect, the board publishes retained online status to `rishir/esp32/status`, sets a retained MQTT last will to `offline`, and subscribes to `rishir/gesture` and `rishir/gesture/status`. It currently does not subscribe to `rishir/gesture/command` or publish `rishir/gesture/ack`.

### Runtime Composition ([index.ts](file:///home/proep/code/school/ee250/ee250project/backend/src/index.ts))

`createAppRuntime()` wires the application services into a single Node.js process listening on `HOST:PORT` (default `0.0.0.0:8080`):

1. **Configuration Loader** (`loadConfig()` in [config.ts](file:///home/proep/code/school/ee250/ee250project/backend/src/config.ts)): Reads `backend/.env` (or repo-root `.env`) without overriding existing environment variables.
2. **Service Layer**:
   - `MqttService`: Manages the `mqtt` client lifecycle, wildcard subscriptions, and command publishing.
   - `SpotifyService`: Handles OAuth 2.0 PKCE authentication, token persistence/refresh, playback control, and Simulation Mode.
   - `WeatherService`: Fetches current weather on startup and refreshes every 30 minutes (`1,800,000 ms`), with manual override support.
   - `LlmService`: Resolves ambiguous/low-confidence gestures using live playback and weather context.
   - `InfluxService`: Optional non-blocking InfluxDB v2 Line Protocol writer (no-ops gracefully when unconfigured/offline; no UI elements depend on it).
   - `GestureProcessor`: Central state machine coordinating debouncing, 5-gesture buffering, Spotify dispatch, ESP32 sync, and in-memory telemetry history (up to 200 events).
3. **Transport Layer**:
   - **Express HTTP Server** ([api.ts](file:///home/proep/code/school/ee250/ee250project/backend/src/routes/api.ts)): Serves REST endpoints under `/api/*` (with localhost/127.0.0.1 CORS headers for cross-port static dev servers) and serves static frontend files from `frontend/`.
   - **WebSocket Server** ([wsService.ts](file:///home/proep/code/school/ee250/ee250project/backend/src/services/wsService.ts)): Attaches `WebSocketServer` to the same HTTP server at `/ws` for bidirectional real-time dashboard updates.
4. **Background Timers**:
   - **Weather refresh**: every 30 minutes.
   - **Spotify state poll**: every 10 seconds when authenticated (`syncCurrentlyPlaying()`).
   - **ESP32 watchdog**: every 10 seconds; marks ESP32 `online = false` if no heartbeat/telemetry has been seen for `65,000 ms`.

---

## 2. Core Data Flows

### 2.1 Gesture Detection → Spotify + ESP32 Pipeline

```mermaid
sequenceDiagram
    participant Pub as Gesture Pipeline
    participant MQTT as MQTT Broker
    participant GP as GestureProcessor
    participant LLM as LlmService
    participant SP as SpotifyService
    participant ESP as ESP32-S3
    participant WS as Frontend (/ws)

    Pub->>MQTT: rishir/gesture {"label","confidence","timestamp"}
    MQTT->>GP: handleMqttGestureMessage()
    GP->>GP: Validate 7 known labels & drop QoS 1 duplicate (label, timestamp)
    alt Known gesture AND confidence >= threshold (0.70)
        GP->>GP: Check debounce / toggle cooldown
        GP->>SP: executeAction(mappedAction)
        GP->>MQTT: rishir/gesture/command {"command", "volume", ...}
    else Unknown OR confidence < threshold
        GP->>GP: Push into 5-gesture rolling buffer
        GP->>LLM: inferIntent(buffer, track, weather, recentCommands)
        LLM-->>GP: Parsed action (or heuristic fallback)
        GP->>SP: executeAction(inferredAction)
        GP->>MQTT: rishir/gesture/command {"command": "LLM_INFERRED", ...}
    end
    MQTT->>ESP: Deliver raw gesture + pipeline status (QoS 1)
    ESP->>ESP: Map label to RGB and flash 500 ms
    ESP-->>MQTT: rishir/esp32/status "online"
    GP->>WS: Broadcast gesture_event, esp32_status, stats_update
```

### 2.2 External Spotify State Synchronization

When Spotify playback is changed outside the dashboard (for example, pausing or changing volume in the desktop/mobile Spotify app), the 10-second poll in `SpotifyService.syncCurrentlyPlaying()` emits `onStateChange(playback)`:

- `GestureProcessor` maintains a `suppressExternalSync` counter around its own `executeAction()` calls so backend-initiated commands do not trigger duplicate sync events.
- On the first poll baseline, `esp32.volume` and initial `PLAY`/`PAUSE` state are hydrated in memory without sending an unexpected MQTT command.
- On subsequent polls, if `isPlaying`, `volumePercent`, or `trackName` changes externally, `handleExternalSpotifyStateChange()` publishes `PLAY`, `PAUSE`, `VOLUME_UP`, `VOLUME_DOWN`, or `NEXT` to `rishir/gesture/command` and broadcasts `esp32_status` over WebSocket. The dashboard reflects the external state; the released firmware remains gesture-driven and does not consume these backend commands.

---

## 3. MQTT Protocol & Edge-Case Handling

Configured in [config.ts](file:///home/proep/code/school/ee250/ee250project/backend/src/config.ts) and [mqtt.ts](file:///home/proep/code/school/ee250/ee250project/backend/src/interfaces/mqtt.ts), implemented in [mqttService.ts](file:///home/proep/code/school/ee250/ee250project/backend/src/services/mqttService.ts) and [gestureProcessor.ts](file:///home/proep/code/school/ee250/ee250project/backend/src/services/gestureProcessor.ts).

### 3.1 Connection & Client ID Safety
- **Default Broker**: `mqtt://broker.hivemq.com:1883` (`MQTT_URL`). Supports `mqtts://` mutual TLS (`MQTT_CA_PATH`, `MQTT_CERT_PATH`, `MQTT_KEY_PATH`).
- **Unique Client ID**: If `MQTT_CLIENT_ID` is blank or matches one of the reserved IDs (`rishir-gesture-pub`, `rishir-gesture-sub`, `rishir-esp32`), `resolveClientId()` generates `rishir-spotify-sub-<8-hex>` so brokers do not kick sibling clients.
- **Wildcard Matching**: `mqttTopicMatches(pattern, topic)` implements MQTT `+` and `#` wildcard matching inside `MqttService` message dispatch.

### 3.2 Topic Contract (`MQTT_TOPIC_PREFIX=rishir`)

| Topic | Direction | QoS | Payload Format | Backend Handling |
| --- | --- | --- | --- | --- |
| `rishir/gesture` | Pipeline → Backend | 1 | JSON `{"label","confidence","timestamp"}` | Validates against 7 known labels; drops QoS 1 duplicates; converts epoch seconds to ms |
| `rishir/gesture/status` | Pipeline or ESP32 → Backend | 1 / 0 | Plain text `"online"`/`"offline"` **or** ESP32 JSON heartbeat | Plain text updates `pipelineOnline` (handles retained replay); JSON (`{...}`) updates `esp32` state & volume |
| `rishir/gesture/command` | Backend → ESP32 (backend-defined) | 0 | JSON `{"command","action","source","gesture","ledColor","volume","armed","timestamp"}` | The backend publishes commands for dashboard/telemetry; the released ESP32 firmware does not subscribe to this topic |
| `rishir/gesture/ack` | ESP32 → Backend (reserved by backend) | 1 | JSON `{"command","status","latencyMs"}` | The backend can match an acknowledgement; the released ESP32 firmware does not publish it |
| `rishir/esp32/status` | ESP32 → Backend | 1 | Plain text `"online"`/`"offline"` | Updates ESP32 availability; the MQTT last will publishes retained `"offline"` |
| `rishir/esp32/#` | ESP32 or dashboard → Backend | 0 | Plain text or backend state fields | Updates `Esp32State` telemetry fields when such messages are present; the released ESP32 firmware currently publishes only `esp32/status` |

### 3.3 Gesture Mapping, Debouncing & Toggle Cooldown

| Incoming `label` | Spotify Action | ESP32 `command` | LED Behavior (ESP32 Firmware) | Cooldown |
| --- | --- | --- | --- | --- |
| `thumb_right` | `next` | `NEXT` | 500 ms blue flash | `DEBOUNCE_MS` (1500 ms) |
| `thumb_left` | `previous` | `PREVIOUS` | 500 ms purple flash | `DEBOUNCE_MS` (1500 ms) |
| `open_palm` | `play_pause` | `PLAY` / `PAUSE` | 500 ms white flash | `TOGGLE_COOLDOWN_MS` (4000 ms) |
| `thumbs_up` | `liked` | `LIKED` | 500 ms green flash | `DEBOUNCE_MS` (1500 ms) |
| `one_finger_up` | `volume_up` | `VOLUME_UP` | 500 ms yellow flash | `DEBOUNCE_MS` (1500 ms) |
| `thumb_down` | `volume_down` | `VOLUME_DOWN` | 500 ms orange flash | `DEBOUNCE_MS` (1500 ms) |
| `fist` | `alert` | `ALERT` | 500 ms pink flash | `TOGGLE_COOLDOWN_MS` (4000 ms) |
| *(LLM fallback)* | inferred action | `LLM_INFERRED` | No firmware label mapping | — |

- **Timestamp Normalization**: `normalizeTimestampToMs()` converts Unix epoch seconds (`< 1e12`, e.g. `1796608004.703692`) to integer milliseconds.
- **QoS 1 Deduplication**: Compares raw `(label, rawTimestamp)` against `lastMqttSeen` before normalization so redelivered QoS 1 frames are dropped exactly once.
- **Toggle Protection**: Because held gestures re-publish every ~2.5 s, toggle gestures (`open_palm`, `fist`) use `max(DEBOUNCE_MS, TOGGLE_COOLDOWN_MS)` (`4000 ms`) while repeatable actions (`volume_up`, `volume_down`, `next`, `previous`) remain responsive.

---

## 4. External Integrations

### 4.1 Spotify OAuth 2.0 PKCE ([spotifyService.ts](file:///home/proep/code/school/ee250/ee250project/backend/src/services/spotifyService.ts))
- Uses **Authorization Code with PKCE** (`generatePkcePair()`: 48 random bytes base64url `code_verifier`, SHA-256 `code_challenge`), requiring only `SPOTIFY_CLIENT_ID` (no client secret).
- Pending `state` tokens are stored in memory with a 10-minute expiration window.
- Tokens (`accessToken`, `refreshToken`, `expiresAt`, `userDisplayName`) are persisted to `SPOTIFY_TOKEN_PATH` (`./data/spotify-tokens.json`) and refreshed automatically 30 seconds before expiry via `grant_type=refresh_token`.
- **Simulation Mode**: If no Spotify account is connected (or if an API call fails, e.g., HTTP 404 when no active playback device is open), `executeSimulatedAction()` updates an internal 4-track simulated player so the dashboard, ESP32 commands, and LLM pipeline continue working end-to-end.

### 4.2 Intelligent LLM Fallback ([llmService.ts](file:///home/proep/code/school/ee250/ee250project/backend/src/services/llmService.ts))
- Triggered by `GestureProcessor.handleDetectedGesture()` whenever a gesture is unknown or `confidence < CONFIDENCE_THRESHOLD` (e.g., via dashboard simulation or `POST /api/simulate/gesture`).
- **Provider Resolution (`LLM_PROVIDER`)**:
  - `auto` selects the first configured key in order: `GEMINI_API_KEY` → `GROQ_API_KEY` → `OPENROUTER_API_KEY` → `mock`.
  - Explicit modes: `gemini`, `groq`, `openrouter`, `ollama`, `mock`.
- **Prompt & Parsing**:
  - Sends the rolling 5-gesture buffer, currently playing track/playlist, current weather (`condition`, `tempF`), and last 5 commands.
  - Constrains output to `[next, previous, pause, volume_up, volume_down, liked, playlist:focus, playlist:party, playlist:sleep]`.
  - `parseLlmAction()` extracts the valid token using a strict word-boundary regex even if the model wraps it in markdown or prose; if parsing or the HTTP request fails, `heuristicFallback()` deterministically maps gesture hints and weather (e.g., rain → `playlist:focus`, warm sunny → `playlist:party`).

### 4.3 OpenWeatherMap ([weatherService.ts](file:///home/proep/code/school/ee250/ee250project/backend/src/services/weatherService.ts))
- Queries `api.openweathermap.org/data/2.5/weather` on startup and every 30 minutes.
- Falls back to a cached `Clear, 72°F` state if `OPENWEATHER_API_KEY` is omitted, and supports runtime overrides (`Rain 58°F`, `Clear 78°F`) for demonstrating mood-aware LLM selection.

---

## 5. HTTP REST & WebSocket API

### 5.1 REST Endpoints ([api.ts](file:///home/proep/code/school/ee250/ee250project/backend/src/routes/api.ts))

| Method & Path | Purpose |
| --- | --- |
| `GET /api/health` | Service health (`mqttConnected`, `pipelineOnline`, `spotifyConnected`, `llmProvider`, `armedMode`) |
| `GET /api/state` | Full `SystemSnapshot` (health, config, weather, spotify, esp32, buffers, `lastLlmTrace`, events, stats) |
| `GET /api/events` | Event history, aggregate stats, gesture buffer, and last LLM trace |
| `GET /api/auth/spotify/login` | Generates PKCE state/challenge and redirects to `accounts.spotify.com/authorize` |
| `GET /api/auth/spotify/callback` | Exchanges `code` + `code_verifier` for tokens and redirects to `/?spotify_connected=1` |
| `POST /api/auth/spotify/logout` | Clears in-memory and on-disk Spotify tokens, reverting to Simulation Mode |
| `POST /api/spotify/action` | Executes a manual `SpotifyAction` (`{ "action": "..." }`) and updates ESP32 |
| `POST /api/simulate/gesture` | Injects `{ "gesture": "...", "confidence": 0.95, "bypassDebounce": true }` into `GestureProcessor` |
| `POST /api/weather/refresh` | Forces an immediate OpenWeatherMap fetch |
| `POST /api/weather/override` | Sets manual weather `{ "condition": "Rain", "tempF": 58 }` |
| `POST /api/config/threshold` | Updates runtime `confidenceThreshold` (`0.05`–`0.99`) |
| `POST /api/buffer/clear` | Clears the 5-gesture ambiguous buffer |

### 5.2 WebSocket Protocol (`/ws` in [wsService.ts](file:///home/proep/code/school/ee250/ee250project/backend/src/services/wsService.ts))
- **Server → Client**: `init` (on connect), `gesture_event`, `spotify_state`, `weather_update`, `esp32_status`, `health_update`, `buffer_update`, `stats_update`, `config_update`, `error`.
- **Client → Server**: `simulate_gesture`, `spotify_action`, `weather_override`, `weather_refresh`, `clear_buffer`, `toggle_arm`, `set_threshold`.

---

## 6. Frontend Architecture (`frontend/`)

Built with zero runtime frameworks using Vanilla HTML ([index.html](file:///home/proep/code/school/ee250/ee250project/frontend/index.html)), CSS ([styles.css](file:///home/proep/code/school/ee250/ee250project/frontend/styles.css)), and TypeScript ([app.ts](file:///home/proep/code/school/ee250/ee250project/frontend/src/app.ts), [types.ts](file:///home/proep/code/school/ee250/ee250project/frontend/src/types.ts)), bundled by `esbuild` to `frontend/dist/app.js`:

- **Origin Resolution**: `resolveBackendOrigin()` checks `?backend=...`, probes `/api/health` on the current origin, and falls back to `http://127.0.0.1:8080` so the dashboard works both when served directly by Express and when opened from a separate static dev server.
- **Auto-Reconnecting WebSocket**: Connects to `/ws`, hydrates the full `SystemSnapshot` on `init`, and retries every 2 seconds if disconnected.
- **Dashboard Panels**:
  1. **Spotify Playback & Context**: Track metadata, Play/Pause/Prev/Next/Like/Volume controls, and weather context + quick overrides.
  2. **ESP32-S3 Physical Node**: Animated RGB LED orb mirroring firmware colors/patterns, live synced music state (`▶ Playing / ⏸ Paused • Vol %`), last command, acknowledgement fields when supplied, and ESP32 telemetry.
  3. **Gesture Trigger & Threshold**: Live `0.10`–`0.95` confidence threshold slider, buttons for all 7 `rishir` labels, an ambiguous-gesture trigger, and a custom gesture/confidence form.
  4. **LLM Fallback Inspector**: Displays the 5-gesture rolling buffer, recent commands, and the full prompt/raw-output trace from the last LLM inference.
  5. **Live Gesture Telemetry**: Session counters (`Total`, `Model`, `LLM`, `Avg Conf`) and a live event table.

---

## 7. Automated Testing

[pipeline.test.ts](file:///home/proep/code/school/ee250/ee250project/backend/test/pipeline.test.ts) uses Node's native `node:test` runner (`npm test`) to verify:
- LLM response regex extraction and weather/context heuristic fallback
- MQTT wildcard matching (`+`, `#`) and Unix-second → millisecond timestamp normalization
- PKCE verifier/challenge generation and InfluxDB line protocol escaping
- `GestureProcessor` debouncing, 5-gesture buffering, QoS 1 deduplication, invalid payload rejection, `rishir/gesture/status` & `rishir/esp32/#` ingestion, `VOLUME_UP` command emission, and `rishir/gesture/ack` latency updates
- End-to-end HTTP + WebSocket integration on an ephemeral port
