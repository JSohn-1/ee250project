# GestureSync: Touchless Music Control

Team: Rishi Raja, Jacob Sohn

GestureSync uses a webcam, Python MediaPipe/TensorFlow gesture detection, MQTT,
a Node.js/TypeScript backend, Spotify APIs, an ESP32-S3 RGB LED, and a browser
dashboard to provide touchless music control.

SYSTEM REQUIREMENTS
- Python 3.11+
- Node.js 20+
- Webcam
- ESP32-S3-DevKitC-1
- ESP-IDF v6.0+
- Internet access

RUN THE GESTURE DETECTOR
cd hand-detection
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
curl -L -o models/hand_landmarker.task https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task
.venv/bin/python src/pipeline.py

Press q to quit. Use --camera 1 to select a camera, --threshold 0.80 to change
confidence, or --cooldown 2.0 to change gesture repeat suppression.

RUN THE BACKEND AND DASHBOARD
cp .env.example backend/.env
cd backend
npm install
npm run build
npm run dev

Open http://127.0.0.1:8080.
Set SPOTIFY_CLIENT_ID and register
http://127.0.0.1:8080/api/auth/spotify/callback as the Spotify redirect URI.
GEMINI_API_KEY, GROQ_API_KEY, or OPENROUTER_API_KEY enables optional LLM
fallback. OPENWEATHER_API_KEY enables live weather. Without Spotify credentials,
the backend uses simulation mode.

Tests:
cd backend
npm test

RUN THE ESP32
cd hand-detection
cp esp32/main/credentials.h.example esp32/main/credentials.h

Set WIFI_SSID, WIFI_PASSWORD, MQTT_BROKER_URI, and MQTT_USERNAME in
esp32/main/credentials.h. The Wi-Fi network must be 2.4 GHz and have internet.

source ~/.espressif/tools/activate_idf_v6.0.2.sh
cd esp32
idf.py build
idf.py -p <serial-port> flash monitor

The ESP32 subscribes to rishir/gesture and rishir/gesture/status and flashes a
WS2812 LED on GPIO 48 for 500 ms. It blinks cyan while connecting, is solid red
if the detector is offline, and is solid cyan when ready.

GESTURES
thumb_right: next track; blue LED
thumb_left: previous track; purple LED
open_palm: play/pause; white LED
thumbs_up: like track; green LED
one_finger_up: volume up; yellow LED
thumb_down: volume down; orange LED
fist: alert action; pink LED

MQTT
Broker: broker.hivemq.com:1883
Prefix: rishir/
rishir/gesture: JSON gesture event, QoS 1
rishir/gesture/status: retained online/offline detector status, QoS 1
rishir/esp32/status: retained online/offline board status, QoS 1
rishir/gesture/command: backend action JSON, QoS 0
rishir/gesture/ack: reserved backend acknowledgement topic

EXTERNAL LIBRARIES AND SERVICES
Python: OpenCV, MediaPipe 0.10.35, TensorFlow, NumPy, Paho-MQTT 2.x
Backend: Express 5, mqtt.js 5, ws
Frontend: HTML, CSS, TypeScript, esbuild
ESP32: ESP-IDF 6.0, esp-mqtt, cJSON, FreeRTOS, RMT
Training: TensorFlow/Keras, pandas, scikit-learn, matplotlib
Services: HiveMQ, Spotify Web API, OpenWeatherMap, Gemini, Groq,
OpenRouter, or Ollama
