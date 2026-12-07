# GestureSync — Full-Stack Control Plane & Dashboard

Full-stack backend and live web dashboard for **GestureSync (EE 250L)**. It bridges a gesture-detection MQTT publisher, Spotify Web API, OpenWeatherMap, a free LLM fallback, and an ESP32-S3 physical feedback node.

For a deep dive into internal data flows, state synchronization, and API schemas, see [ARCHITECTURE.md](file:///home/proep/code/school/ee250/ee250project/ARCHITECTURE.md).

---

## How It Works

1. **MQTT Ingestion**: Subscribes to `rishir/gesture/#` (QoS 1) and `rishir/esp32/#` on `broker.hivemq.com:1883` using a unique `rishir-spotify-sub-*` client ID, deduplicating QoS 1 repeats and normalizing Unix-second timestamps.
2. **Event Routing & LLM Fallback**: High-confidence gestures map directly to Spotify actions; ambiguous/low-confidence gestures push into a 5-gesture rolling buffer and query an LLM (Gemini, Groq, OpenRouter, Ollama, or local mock heuristic) enriched with the active track and weather.
3. **Spotify OAuth 2.0 PKCE**: Controls real Spotify playback (`next`, `previous`, `play`/`pause`, `volume`, `liked`, mood playlists) with automatic token refresh, or runs in Simulation Mode when disconnected. External Spotify changes are polled every 10 s and synced back to the ESP32.
4. **ESP32-S3 Feedback**: Publishes JSON commands (`NEXT`, `PREVIOUS`, `PAUSE`, `PLAY`, `LIKED`, `VOLUME_UP`, `VOLUME_DOWN`, `ALERT`, `LLM_INFERRED`) to `rishir/gesture/command` and tracks heartbeats/acks on `rishir/gesture/status` and `rishir/gesture/ack`.
5. **Live Dashboard**: Express serves `frontend/` (`Vanilla HTML/CSS/TypeScript` bundled with `esbuild`) and streams real-time state over `/ws`.

---

## Quick Start

### 1. Configure Environment
```bash
cp .env.example backend/.env
```
Edit `backend/.env`:
- **MQTT**: Defaults to `MQTT_URL=mqtt://broker.hivemq.com:1883` and `MQTT_TOPIC_PREFIX=rishir`. Leave `MQTT_CLIENT_ID=` blank to auto-generate a unique `rishir-spotify-sub-*` ID.
- **Spotify**: Set `SPOTIFY_CLIENT_ID` and register `http://127.0.0.1:8080/api/auth/spotify/callback` as a Redirect URI (**Web API**) in the Spotify Developer Dashboard.
- **LLM (optional)**: Set `GEMINI_API_KEY`, `GROQ_API_KEY`, `OPENROUTER_API_KEY`, or `LLM_PROVIDER=ollama` (defaults to built-in `mock` heuristic if unset).
- **Weather (optional)**: Set `OPENWEATHER_API_KEY` (refreshes on startup and every 30 minutes).

### 2. Build & Run
```bash
cd backend
npm install
npm run build
npm run dev
```
Open **`http://127.0.0.1:8080`**.

### 3. Typecheck & Tests
```bash
cd backend
npm run typecheck
npm test
```

---

## MQTT Topics & Gesture Mapping

| Topic | Direction | Payload |
| --- | --- | --- |
| `rishir/gesture` | Pipeline → Backend | `{"label":"thumbs_up","confidence":0.9974,"timestamp":1796608004.703692}` |
| `rishir/gesture/command` | Backend → ESP32 | `{"command":"LIKED","action":"liked","source":"model","volume":60,...}` |
| `rishir/gesture/ack` | ESP32 → Backend | `{"command":"LIKED","status":"completed"}` |
| `rishir/gesture/status` | Pipeline / ESP32 → Backend | `"online"` / `"offline"` or ESP32 JSON heartbeat |

| `label` | Spotify Action | ESP32 Command |
| --- | --- | --- |
| `thumb_right` | Next track | `NEXT` |
| `thumb_left` | Previous track | `PREVIOUS` |
| `open_palm` | Play / Pause toggle | `PLAY` / `PAUSE` |
| `thumbs_up` | Add to Liked Songs | `LIKED` |
| `one_finger_up` | Volume up | `VOLUME_UP` |
| `thumb_down` | Volume down | `VOLUME_DOWN` |
| `fist` | Alert / Arm mode | `ALERT` |
