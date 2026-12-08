# GestureSync: Touchless Music Control (EE 250L)

**Team:** Rishi Raja, Jacob Sohn

A webcam detects hand gestures and publishes them over MQTT (`broker.hivemq.com:1883`, topic prefix `rishir`). A backend turns each gesture into a Spotify action and shows it on a live dashboard; an ESP32 flashes its RGB LED for each gesture.

| Folder | Contents |
| --- | --- |
| `hand-detection/` | Gesture detector (Python) + ESP32 firmware (C) |
| `backend/`, `frontend/` | Backend + dashboard (TypeScript) |

Start the parts in any order; they only talk through the MQTT broker.

## 1. Gesture Detector

Requires Python 3.11 and a webcam. Run from `hand-detection/`:

```bash
cd hand-detection
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
curl -L -o models/hand_landmarker.task https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task
.venv/bin/python src/pipeline.py
```

Press `q` in the camera window to quit. The trained model is already in `models/`.

> **Note:** `thumb_left` and `thumb_right` were trained on one teammate's hand only, so they may be unreliable for other people.

### Hand-Detection Pipeline

The detector runs entirely on the host computer:

1. OpenCV captures and horizontally mirrors the webcam frame, trying camera index `0` and then `1` unless `--camera` is supplied.
2. MediaPipe Hand Landmarker detects at most one hand and returns 21 3D landmarks.
3. The pipeline translates the hand so the wrist is at `(0, 0)`, scales it using landmark 9 (middle-finger MCP), and writes 42 features (x/y for all 21 landmarks).
4. A TensorFlow dense neural network predicts one of eight classes: seven supported gestures plus `not_our_gesture`.
5. Centroid-distance thresholds act as an out-of-distribution guard. A prediction is rejected when it is too far from its class centroid.
6. A per-gesture 1.5-second cooldown suppresses repeated detections. The confidence threshold defaults to `0.70` and can be changed with `--threshold`.

The released model is a dense `42 -> 128 -> 64 -> 8` network with ReLU layers and dropout. Training combines team-recorded thumb-side gestures with HaGRID landmark data for the other gestures and negative examples.

The pipeline publishes retained status to `rishir/gesture/status` (`online`/`offline`) and QoS 1 JSON gesture events to `rishir/gesture`:

```json
{"label":"thumb_right","confidence":0.94,"timestamp":1796608004.703692}
```

## 2. Backend + Dashboard

Requires Node.js 20+. Run from the repo root:

```bash
cp .env.example backend/.env
```

In `backend/.env`:

| Variable | Purpose |
| --- | --- |
| `SPOTIFY_CLIENT_ID` | Required for real Spotify. Register `http://127.0.0.1:8080/api/auth/spotify/callback` as a Redirect URI in the Spotify Developer Dashboard. Without it, the backend runs in Simulation Mode. |
| `GEMINI_API_KEY` or `GROQ_API_KEY` | Optional, for the LLM fallback |
| `OPENWEATHER_API_KEY` | Optional, for weather context |

```bash
cd backend
npm install
npm run build
npm run dev
```

Open <http://127.0.0.1:8080> and click **Connect Spotify**. Keep Spotify open and playing on a device. Run tests with `npm test`.

## 3. ESP32 LED

Requires an ESP32-S3-DevKitC-1 and ESP-IDF v6.0+. Run from `hand-detection/`:

```bash
cd hand-detection
cp esp32/main/credentials.h.example esp32/main/credentials.h
```

Set `WIFI_SSID` and `WIFI_PASSWORD` in `credentials.h` (a 2.4 GHz network with internet). Then:

```bash
source ~/.espressif/tools/activate_idf_v6.0.2.sh
cd esp32
idf.py build flash monitor
```

Add `-p <port>` if needed; `Ctrl-]` exits the monitor.

### ESP32 Runtime and MQTT

The firmware initializes NVS, a WS2812 RGB LED on GPIO 48, Wi-Fi, and ESP-MQTT. A 20 ms FreeRTOS indicator task owns the LED. It retries Wi-Fi in the background and continuously refreshes the following state:

| LED | Meaning |
| --- | --- |
| Blinking cyan | Wi-Fi or MQTT is not connected |
| Solid red | MQTT is connected, but `rishir/gesture/status` reports the detector offline |
| Solid cyan | MQTT and detector are both ready |
| Colored 0.5 s flash | A recognized gesture was received |

The ESP32 subscribes to `rishir/gesture` and `rishir/gesture/status`. It parses the gesture JSON, maps each label to an RGB color, and flashes the LED for 500 ms; its `rishir/esp32/status` retained status can also be published with last will `"offline"`. The current firmware does not subscribe to backend gesture commands or publish gesture acknowledgements.

```text
Camera pipeline -> rishir/gesture -> ESP32 LED
                  rishir/gesture/status
                                  rishir/esp32/status
```

## Gestures

| Gesture | Spotify action | ESP32 flash |
| --- | --- | --- |
| `thumb_right` | Next track | Blue |
| `thumb_left` | Previous track | Purple |
| `open_palm` | Play / pause | White |
| `thumbs_up` | Add to Liked Songs | Green |
| `one_finger_up` | Volume up | Yellow |
| `thumb_down` | Volume down | Orange |
| `fist` | Alert | Pink |

## External Libraries and Services

| Part | Libraries / services |
| --- | --- |
| Detector | opencv-python, mediapipe 0.10.35, tensorflow, numpy, paho-mqtt 2.x |
| Backend | express, mqtt (mqtt.js), ws; dev: typescript, tsx, esbuild |
| ESP32 | ESP-IDF v6.0.2, espressif/mqtt, espressif/cjson (auto-downloaded) |
| Training | Google Colab (tensorflow, pandas, scikit-learn, matplotlib) |
| Models / data | MediaPipe Hand Landmarker (Google), HaGRID v2 dataset |
| Services | HiveMQ public MQTT broker, Spotify Web API, OpenWeatherMap, Gemini / Groq LLM APIs |

## Optional: Retrain the Model

Run from `hand-detection/`:

1. Record thumb data (350 rows each, appended to `data/gestures.csv`):

   ```bash
   .venv/bin/python src/collect_data.py --label thumb_left
   .venv/bin/python src/collect_data.py --label thumb_right
   ```

2. Download and unzip the [HaGRID landmarks](https://rndml-team-cv.obs.ru-moscow-1.hc.sbercloud.ru/datasets/hagrid_v2/annotations_with_landmarks/annotations.zip) (~720 MB) to `~/Downloads/hagrid_annotations`, then build the CSVs:

   ```bash
   .venv/bin/python claude-scripts/convert_hagrid.py ~/Downloads/hagrid_annotations/annotations data/gestures_hagrid.csv
   .venv/bin/python claude-scripts/convert_hagrid_negative.py ~/Downloads/hagrid_annotations/annotations data/gestures_hagrid_negative.csv
   ```

3. Open `notebooks/train_gesture_model.ipynb` in Google Colab, upload the 3 `.csv` files to the Files panel, then **Runtime → Run all**.

4. Unzip the downloaded `gesturesync_models.zip` into `models/` (replace all 4 files).
