# GestureSync — Full-Stack Control Plane & Live Dashboard

Full-stack backend and live dashboard for **GestureSync (EE 250L Final Project)**:
- **MQTT Subscriber (`rishir/#`)**: Connects to `broker.hivemq.com:1883` (configurable) with a unique `rishir-spotify-sub-*` client ID, subscribes to `rishir/gesture/#` (QoS 1) and `rishir/esp32/#`, drops QoS 1 duplicate `(label, timestamp)` deliveries, and converts Unix epoch seconds to milliseconds.
- **WebSocket** (`/ws`) real-time streaming to the Vanilla HTML/CSS/TypeScript dashboard
- **Spotify Web API** with OAuth 2.0 PKCE + automatic token refresh (and built-in Simulation Mode when disconnected)
- **Free LLM Fallback** supporting **Google Gemini**, **Groq**, **OpenRouter**, **Ollama**, and a zero-config context-aware **mock heuristic**
- **OpenWeatherMap API** refreshed on startup and every 30 minutes (with UI override for demos)
- **TIG Stack** (`docker-compose.yml` for Mosquitto, InfluxDB v2, and Grafana with a pre-provisioned 5-panel dashboard)

---

## Quick Start

### 1. Configure Environment
```bash
cp .env.example backend/.env
```
Edit `backend/.env` to add optional API keys:
- **MQTT**: Defaults to `MQTT_URL=mqtt://broker.hivemq.com:1883` and `MQTT_TOPIC_PREFIX=rishir`. Leave `MQTT_CLIENT_ID=` blank so a unique `rishir-spotify-sub-<hex>` ID is generated automatically.
- **Spotify**: `SPOTIFY_CLIENT_ID` (register `http://127.0.0.1:8080/api/auth/spotify/callback` as a Redirect URI in the Spotify Developer Dashboard, choosing **Web API**).
- **Free LLM** (pick one, or leave empty for `mock` heuristic):
  - `GEMINI_API_KEY` (Google AI Studio free tier)
  - `GROQ_API_KEY` (Groq free tier)
  - `OPENROUTER_API_KEY` (OpenRouter `:free` models)
  - `LLM_PROVIDER=ollama` (local Ollama)
- **OpenWeatherMap**: `OPENWEATHER_API_KEY`

### 2. Build & Run the Full-Stack Server
```bash
cd backend
npm install
npm run build
npm run dev
```
Open **`http://127.0.0.1:8080`** in your browser.

### 3. Optional: Start Local Docker TIG + Mosquitto Stack
```bash
docker compose up -d
```
- **InfluxDB v2**: `http://localhost:8086` (org `gesturesync`, bucket `gesture_events`)
- **Grafana**: `http://localhost:3001` (admin/gesturesync — preloaded **GestureSync — Live Telemetry** dashboard)

### 4. Run Automated Tests & Typecheck
```bash
cd backend
npm run typecheck
npm test
```

---

## MQTT IPC Contract (`GestureSync_MQTT_Payloads.md`)

- **Broker**: `broker.hivemq.com:1883` (plain MQTT, anonymous)
- **Topic Prefix**: `rishir/` (`MQTT_TOPIC_PREFIX=rishir`)

| Topic | Direction | Format / Notes |
| --- | --- | --- |
| `rishir/gesture` | Gesture Pipeline → Backend | QoS 1 JSON: `{"label":"thumbs_up","confidence":0.9974,"timestamp":1796608004.703692}` |
| `rishir/gesture/status` | Gesture Pipeline → Backend | QoS 1 retained plain text: `online` / `offline` |
| `rishir/esp32/status` | ESP32-S3 → Backend | Retained plain text: `online` / `offline` |
| `rishir/esp32/ip`, `temp`, `rssi`, `uptime`, `button` | ESP32-S3 → Backend | Plain text board telemetry |

### Gesture Label → Spotify Action & ESP32 LED Color

| `label` | Spotify Action | ESP32 LED Color |
| --- | --- | --- |
| `thumb_right` | Next track | Blue |
| `thumb_left` | Previous track | Purple |
| `open_palm` | Pause / Play toggle *(extra toggle cooldown)* | White |
| `thumbs_up` | Add to Liked Songs | Green |
| `one_finger_up` | Volume up | Yellow |
| `thumb_down` | Volume down | Orange |
| `fist` | Alert / Arm mode *(toggle)* | Pink |
