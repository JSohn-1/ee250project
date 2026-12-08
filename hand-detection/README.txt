GestureSync - Touchless Music Control (EE 250L)
Team: Rishi Raja, Jacob Sohn
================================================

A webcam detects hand gestures and publishes them over MQTT
(broker.hivemq.com:1883, topic prefix rishir). A backend turns each gesture
into a Spotify action and shows it on a live dashboard; an ESP32 flashes its
RGB LED for each gesture.

Code (in the ee250project repo):
  hand-detection/       gesture detector (Python) + ESP32 firmware (C)
  backend/, frontend/   backend + dashboard (TypeScript)

Start the parts in any order; they only talk through the MQTT broker.


1. GESTURE DETECTOR (hand-detection/, Python 3.11 + webcam)
-----------------------------------------------------------
  python3 -m venv .venv
  .venv/bin/pip install -r requirements.txt
  curl -L -o models/hand_landmarker.task https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task
  .venv/bin/python src/pipeline.py

Press q in the camera window to quit. The trained model is already in
models/. thumb_left/thumb_right were trained on one teammate's hand only,
so they may be unreliable for other people.


2. BACKEND + DASHBOARD (repo root, Node.js 20+)
---------------------------------------------------
  cp .env.example backend/.env

In backend/.env:
  SPOTIFY_CLIENT_ID    required for real Spotify. Register
                       http://127.0.0.1:8080/api/auth/spotify/callback as a
                       Redirect URI in the Spotify Developer Dashboard.
                       Without it, the backend runs in Simulation Mode.
  GEMINI_API_KEY or GROQ_API_KEY   optional, for the LLM fallback
  OPENWEATHER_API_KEY              optional, for weather context

  cd backend
  npm install
  npm run build
  npm run dev

Open http://127.0.0.1:8080 and click "Connect Spotify". Keep Spotify open
and playing on a device. Tests: npm test


3. ESP32 LED (hand-detection/esp32/, ESP32-S3-DevKitC-1, ESP-IDF v6.0+)
-----------------------------------------------------------------------
  cp esp32/main/credentials.h.example esp32/main/credentials.h
  (set WIFI_SSID / WIFI_PASSWORD; 2.4 GHz network with internet)

  source ~/.espressif/tools/activate_idf_v6.0.2.sh
  cd esp32
  idf.py build flash monitor          (add -p <port> if needed; Ctrl-] exits)

LED: blinking cyan = connecting, red = detector not running, solid cyan =
ready, bright 0.5 s flash = gesture received.


GESTURES
--------
  Gesture         Spotify action        ESP32 flash
  thumb_right     next track            blue
  thumb_left      previous track        purple
  open_palm       play / pause          white
  thumbs_up       add to Liked Songs    green
  one_finger_up   volume up             yellow
  thumb_down      volume down           orange
  fist            alert                 pink


EXTERNAL LIBRARIES AND SERVICES
-------------------------------
Detector:  opencv-python, mediapipe 0.10.35, tensorflow, numpy, paho-mqtt 2.x
Backend:   express, mqtt (mqtt.js), ws; dev: typescript, tsx, esbuild
ESP32:     ESP-IDF v6.0.2, espressif/mqtt, espressif/cjson (auto-downloaded)
Training:  Google Colab (tensorflow, pandas, scikit-learn, matplotlib)
Models/data: MediaPipe Hand Landmarker (Google), HaGRID v2 dataset
Services:  HiveMQ public MQTT broker, Spotify Web API, OpenWeatherMap,
           Gemini / Groq LLM APIs


OPTIONAL: RETRAIN THE MODEL (hand-detection/)
---------------------------------------------
1. Record thumb data (350 rows each, appended to data/gestures.csv):
     .venv/bin/python src/collect_data.py --label thumb_left
     .venv/bin/python src/collect_data.py --label thumb_right
2. Download and unzip the HaGRID landmarks (~720 MB) to ~/Downloads/hagrid_annotations:
     https://rndml-team-cv.obs.ru-moscow-1.hc.sbercloud.ru/datasets/hagrid_v2/annotations_with_landmarks/annotations.zip
   then build the CSVs:
     .venv/bin/python claude-scripts/convert_hagrid.py ~/Downloads/hagrid_annotations/annotations data/gestures_hagrid.csv
     .venv/bin/python claude-scripts/convert_hagrid_negative.py ~/Downloads/hagrid_annotations/annotations data/gestures_hagrid_negative.csv
3. open notebooks/train_gesture_model.ipynb in Google
   Colab, upload the 3 .csv files to the Files panel, Runtime -> Run all.
4. Unzip the downloaded gesturesync_models.zip into models/ (replace all 4 files).
