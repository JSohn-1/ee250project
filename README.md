# GestureSync — Full-Stack Control Plane & Live Dashboard

Full-stack backend and live dashboard for **GestureSync (EE 250L Final Project)**:
- **MQTT IPC** (`gestures/detected` -> Backend -> `gestures/command` -> ESP32-S3, plus `gestures/status` and `gestures/ack`)
- **WebSocket** (`/ws`) real-time streaming to the Vanilla HTML/CSS/TypeScript dashboard
- **Spotify Web API** with OAuth 2.0 PKCE + automatic token refresh (and built-in Simulation Mode when disconnected)
- **Free LLM Fallback** supporting **Google Gemini**, **Groq**, **OpenRouter**, **Ollama**, and a zero-config context-aware **mock heuristic**
- **OpenWeatherMap API** refreshed on startup and every 30 minutes (with UI override for demos)
- **TIG Stack** (`docker-compose.yml` for Mosquitto, InfluxDB v2, and Grafana with a pre-provisioned 5-panel dashboard)

---

## Project Structure

```text
├── docker-compose.yml            # Mosquitto + InfluxDB v2 + Grafana
├── .env.example                  # All backend & API configuration variables
├── backend/
│   ├── src/
│   │   ├── index.ts              # Express HTTP + WebSocket server entrypoint
│   │   ├── config.ts             # Typed env loader
│   │   ├── interfaces/           # MQTT, gesture mapping, and telemetry types
│   │   ├── routes/api.ts         # REST endpoints + Spotify OAuth PKCE routes
│   │   └── services/
│   │       ├── mqttService.ts    # Mosquitto client (mqtt:// and mqtts:// mTLS)
│   │       ├── gestureProcessor.ts # Debouncing, 5-gesture buffer, routing
│   │       ├── llmService.ts     # Gemini / Groq / OpenRouter / Ollama / Mock
│   │       ├── spotifyService.ts # OAuth 2.0 PKCE + playback endpoints
│   │       ├── weatherService.ts # OpenWeatherMap polling + override
│   │       ├── influxService.ts  # InfluxDB v2 Line Protocol writer
│   │       └── wsService.ts      # WebSocket server (/ws)
│   └── test/pipeline.test.ts     # Unit + HTTP/WebSocket integration tests
├── frontend/
│   ├── index.html                # Live control & telemetry dashboard
│   ├── styles.css                # Dark-mode dashboard + ESP32 LED animations
│   └── src/app.ts                # Vanilla TypeScript WebSocket client
└── infra/
    ├── certs/generate-certs.sh   # Mutual TLS CA + server + ESP32 certs
    ├── mosquitto/config/         # Plaintext (1883) & mTLS (8883) configs
    └── grafana/                  # Provisioned InfluxDB datasource & 5-panel dashboard
```

---

## Quick Start

### 1. Configure Environment
```bash
cp .env.example .env
```
Edit `.env` to add optional free API keys:
- **Spotify**: `SPOTIFY_CLIENT_ID` (register `http://127.0.0.1:8080/api/auth/spotify/callback` as a Redirect URI in the Spotify Developer Dashboard)
- **Free LLM** (pick one, or leave empty for `mock` heuristic):
  - `GEMINI_API_KEY` (Google AI Studio free tier)
  - `GROQ_API_KEY` (Groq free tier)
  - `OPENROUTER_API_KEY` (OpenRouter `:free` models)
  - `LLM_PROVIDER=ollama` (local Ollama)
- **OpenWeatherMap**: `OPENWEATHER_API_KEY`

### 2. Start Infrastructure (Mosquitto + InfluxDB + Grafana)
```bash
docker compose up -d
```
- **Mosquitto**: `mqtt://localhost:1883` (WebSockets `9001`, mTLS `8883`)
- **InfluxDB v2**: `http://localhost:8086` (org `gesturesync`, bucket `gesture_events`)
- **Grafana**: `http://localhost:3001` (admin/gesturesync — preloaded **GestureSync — Live Telemetry** dashboard)

### 3. Build & Run the Full-Stack Server
```bash
cd backend
npm install
npm run build
npm run dev
```
Open **`http://127.0.0.1:8080`** in your browser.

### 4. Run Automated Tests & Typecheck
```bash
cd backend
npm run typecheck
npm test
```

---

## MQTT IPC Contract (for Gesture Monitor & ESP32-S3)

| Topic | Direction | QoS | JSON Payload |
| --- | --- | --- | --- |
| `gestures/detected` | Gesture Monitor → Backend | 0 | `{"gesture":"swipe_right","confidence":0.95,"timestamp":1700000000000}` |
| `gestures/command` | Backend → ESP32-S3 | 0 | `{"command":"NEXT","action":"next","source":"model","volume":60,"armed":false,"timestamp":1700000000015}` |
| `gestures/status` | ESP32-S3 → Backend | 0 | `{"deviceId":"esp32-s3","status":"online","ledState":"IDLE","rssi":-54,"uptimeSec":320}` |
| `gestures/ack` | ESP32-S3 → Backend | 1 | `{"command":"NEXT","status":"ok","latencyMs":24}` |

### Mutual TLS (Optional)
```bash
./infra/certs/generate-certs.sh localhost
```
Then mount `mosquitto-tls.conf` in `docker-compose.yml` and set `MQTT_URL=mqtts://localhost:8883` with `MQTT_CA_PATH`, `MQTT_CERT_PATH`, `MQTT_KEY_PATH` in `.env`.
