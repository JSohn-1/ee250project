# GestureSync: Touchless Music Control

**EE 250L Final Project**

**Team:** Rishi Raja, Jacob Sohn

GestureSync is an end-to-end IoT music controller. A webcam node extracts hand landmarks and classifies seven gestures, a TypeScript backend processes MQTT events and controls Spotify, an ESP32-S3 provides local physical feedback, and a browser dashboard displays the complete system state.

## System Overview

```mermaid
flowchart LR
    Cam["Webcam"] --> CV["Python CV Pipeline"]
    CV -->|"MQTT QoS 1<br/>rishir/gesture"| Broker["HiveMQ Public Broker"]
    CV -->|"Retained status<br/>rishir/gesture/status"| Broker
    Broker -->|"Gesture/status"| Backend["Node.js / Express Backend"]
    Backend -->|"REST / OAuth 2.0 PKCE"| Spotify["Spotify Web API"]
    Backend -->|"Weather / LLM"| Services["OpenWeatherMap / Gemini / Groq"]
    Backend -->|"MQTT commands"| Broker
    Broker -->|"Gesture/status"| ESP["ESP32-S3 + WS2812 LED"]
    Backend <-->|"WebSocket / REST"| Frontend["Browser Dashboard"]
```

## Nodes

### 1. Laptop / Webcam Node

The Python detector reads a mirrored webcam frame, uses MediaPipe Hand Landmarker to locate 21 hand landmarks, and converts those landmarks into a 42-value feature vector:

- Camera capture is provided by OpenCV.
- The wrist becomes `(0, 0)` and landmark 9 (middle-finger metacarpophalangeal joint) provides scale normalization.
- TensorFlow predicts a gesture from the normalized vector.
- A centroid/OOD guard rejects inputs that are too far from the selected class's training distribution.
- The model predicts seven gestures or `not_our_gesture`.
- Low confidence and rejected predictions are not published.
- Each class has a 1.5-second local cooldown. `--cooldown` changes it and `--threshold` changes the default 0.70 confidence cutoff.

### 2. MQTT Broker

HiveMQ is the public MQTT transport for plain MQTT on port 1883. The shared topic prefix is `rishir/`.

| Topic | Direction | QoS | Format |
| --- | --- | --- | --- |
| `rishir/gesture` | Python -> backend and ESP32 | 1 | JSON with `label`, `confidence`, and Unix timestamp |
| `rishir/gesture/status` | Python -> backend and ESP32 | 1 | Retained plain text: `online` or `offline` |
| `rishir/esp32/status` | ESP32 -> backend | 1 | Retained plain text: `online` or `offline` |
| `rishir/gesture/command` | Backend -> subscribers | 0 | JSON backend action payload |
| `rishir/gesture/ack` | Reserved ESP32 acknowledgement topic | 1 | JSON acknowledgement payload |

The Python publisher provides a retained `online` status and a Last Will `offline` status. Gesture messages are not retained. The backend removes exact QoS duplicates by `(label, timestamp)` and normalizes Unix timestamps to milliseconds.

### 3. TypeScript Backend

The Express backend is the MQTT and external-service central node. It:

- subscribes to gesture, status, ESP32, and acknowledgement topics;
- validates gesture labels and applies debouncing;
- maps gestures to Spotify actions;
- maintains a five-gesture ambiguity buffer;
- invokes a configured LLM for low-confidence or unknown gestures;
- falls back to a deterministic local heuristic;
- exchanges Spotify tokens using OAuth 2.0 Authorization Code with PKCE;
- polls Spotify every 10 seconds and synchronizes external playback changes;
- publishes gesture/action JSON to MQTT for dashboard and ESP32 telemetry;
- serves REST APIs and a WebSocket server at `/ws`; and
- can optionally write event data to InfluxDB.

Because the Spotify API may have no active playback device, the backend includes a four-track simulation mode that keeps the dashboard, MQTT, and gesture processor usable.

### 4. ESP32-S3 Feedback Node

The ESP32-S3 is a Wi-Fi/MQTT physical node with a WS2812 RGB LED on GPIO 48.

- ESP-IDF v6.0+ initializes NVS, Wi-Fi, ESP-MQTT, and the RMT LED driver.
- Wi-Fi credentials are configured locally in `esp32/main/credentials.h`.
- The board subscribes to `rishir/gesture` and `rishir/gesture/status`.
- Gesture JSON is validated before the label is converted to an RGB color.
- A FreeRTOS task refreshes the LED every 20 ms.
- A recognized gesture flashes for 500 ms.
- The board publishes retained `rishir/esp32/status` and has a retained `offline` MQTT Last Will.

| State | LED |
| --- | --- |
| Connecting to Wi-Fi or MQTT | Blinking cyan |
| MQTT connected, pipeline offline | Solid red |
| MQTT connected, pipeline ready | Solid cyan |
| Recognized gesture | 500 ms gesture color |

The released ESP32 firmware reads raw gesture and pipeline-status topics directly. It does not currently subscribe to backend `rishir/gesture/command` messages or publish acknowledgement events.

### 5. Browser Dashboard

The frontend is framework-free HTML, CSS, and TypeScript:

- shows Spotify playback, track, liked status, volume, and weather;
- provides manual playback and weather controls;
- offers a live gesture confidence threshold and simulated gesture controls;
- displays the five-item ambiguous gesture buffer and LLM trace;
- receives real-time updates through WebSocket `/ws`;
- mirrors ESP32 LED state and music state; and
- reconnects to the WebSocket automatically.

## Gesture and Action Mapping

| Gesture | Hand pose | Spotify behavior | ESP32 color |
| --- | --- | --- | --- |
| `thumb_right` | Thumb extended to the user's right | Next track | Blue |
| `thumb_left` | Thumb extended to the user's left | Previous track | Purple |
| `open_palm` | Flat palm, fingers extended | Play/pause | White |
| `thumbs_up` | Thumb pointing up | Add to Liked Songs | Green |
| `one_finger_up` | Index finger up | Volume up | Yellow |
| `thumb_down` | Thumb pointing down | Volume down | Orange |
| `fist` | Closed fist | Alert command | Pink |

Held gestures can repeat after the applicable cooldown. Open-palm and fist use a four-second backend toggle cooldown; the remaining gestures use 1.5 seconds. LLM fallback can infer a Spotify or playlist action for an uncertain sequence.

## Setup

### Requirements

- Python 3.11+
- Node.js 20+
- Webcam
- ESP32-S3-DevKitC-1
- ESP-IDF v6.0+
- Internet access to HiveMQ

### 1. Gesture Detector

```bash
cd hand-detection
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
curl -L -o models/hand_landmarker.task \
  https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task
.venv/bin/python src/pipeline.py
```

Use `--camera 1` to select another camera, `--threshold 0.80` to change confidence, or `--cooldown 2.0` to change local repeat suppression. Press `q` to quit.

### 2. Backend and Dashboard

```bash
cp .env.example backend/.env
cd backend
npm install
npm run build
npm run dev
```

Open `http://127.0.0.1:8080`.

Configure `backend/.env`:

| Variable | Purpose |
| --- | --- |
| `SPOTIFY_CLIENT_ID` | Enables real Spotify control. Register `http://127.0.0.1:8080/api/auth/spotify/callback` in Spotify's developer dashboard. |
| `GEMINI_API_KEY`, `GROQ_API_KEY`, or `OPENROUTER_API_KEY` | Optional LLM provider for ambiguous gestures. |
| `OLLAMA_URL` | Optional local Ollama provider. |
| `OPENWEATHER_API_KEY` | Optional live weather context. |
| `MQTT_URL` | Defaults to `mqtt://broker.hivemq.com:1883`. |

Without Spotify credentials, the backend automatically remains in simulation mode. Run backend tests with:

```bash
cd backend
npm test
```

### 3. ESP32-S3

```bash
cd hand-detection
cp esp32/main/credentials.h.example esp32/main/credentials.h
```

Set `WIFI_SSID`, `WIFI_PASSWORD`, `MQTT_BROKER_URI`, and `MQTT_USERNAME` in `esp32/main/credentials.h`. The Wi-Fi network must be 2.4 GHz and have internet access.

```bash
source ~/.espressif/tools/activate_idf_v6.0.2.sh
cd esp32
idf.py build
idf.py flash monitor
```

Use `idf.py -p <serial-port> flash monitor` when needed. Press `Ctrl-]` to exit the monitor.

## Data and Model Training

The released TensorFlow model is stored in `hand-detection/models/`. Training is implemented in `hand-detection/notebooks/train_gesture_model.ipynb`.

- Team webcam recordings provide `thumb_left` and `thumb_right`.
- The notebook combines those samples with HaGRID landmark datasets for the other five gestures and negative examples.
- The feature matrix is 42 columns wide: x and y coordinates for 21 landmarks.
- An 80/20 stratified split evaluates the dense 128/64-unit classifier.
- Per-class centroids and 99th-percentile distance thresholds, multiplied by 1.3, reject out-of-distribution poses.

The thumb gestures should be retrained from diverse users and lighting conditions. The current data is from only one teammate and is less reliable for other people.

To collect additional thumb samples:

```bash
cd hand-detection
.venv/bin/python src/collect_data.py --label thumb_left --target 350
.venv/bin/python src/collect_data.py --label thumb_right --target 350
```

## External Libraries

| Component | Main libraries and services |
| --- | --- |
| Hand detector | OpenCV, MediaPipe 0.10.35, TensorFlow, NumPy, Paho-MQTT 2.x |
| Backend | Express 5, mqtt.js 5, WebSocket `ws`, Node fetch |
| Frontend | Vanilla HTML/CSS/TypeScript, esbuild |
| ESP32 | ESP-IDF 6.0, esp-mqtt, cJSON, FreeRTOS, RMT/WS2812 |
| Training | TensorFlow/Keras, pandas, scikit-learn, matplotlib |
| Cloud services | HiveMQ public broker, Spotify Web API, OpenWeatherMap, Gemini/Groq/OpenRouter/Ollama |
