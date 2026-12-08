# GestureSync: Touchless Music Control

**EE 250L Final Project**

**Team:** Rishi Raja, Jacob Sohn

## Objective

GestureSync is an end-to-end IoT controller that enables touchless Spotify control using a webcam. It recognizes seven hand gestures, publishes events through MQTT, processes them in a central Node.js backend, controls Spotify, and provides physical feedback with an ESP32-S3 RGB LED. The project connects the user's laptop and webcam, a public MQTT broker/backend, Spotify and optional weather/LLM services, and an ESP32-S3. It therefore demonstrates data collection, real-time machine learning, node-to-node communication, external API integration, visualization, and control.

## System Block Diagram

```mermaid
flowchart LR
    Cam["Webcam"] --> OpenCV["OpenCV capture"]
    OpenCV --> MP["MediaPipe<br/>21 landmarks"]
    MP --> Features["Wrist-relative, normalized<br/>42-value feature vector"]
    Features --> ANN["TensorFlow classifier<br/>+ centroid OOD guard"]
    ANN -->|"JSON, MQTT QoS 1"| Broker["HiveMQ broker"]
    ANN -->|"Retained online/offline status"| Broker
    Broker -->|"rishir/gesture/#"| Backend["TypeScript / Express backend"]
    Backend -->|"MQTT command payload"| Broker
    Broker -->|"Gesture/status"| ESP["ESP32-S3<br/>Wi-Fi + WS2812 LED"]
    Backend -->|"OAuth 2.0 PKCE / REST"| Spotify["Spotify Web API"]
    Backend -->|"Weather context"| Weather["OpenWeatherMap"]
    Backend -->|"Context + fallback"| LLM["Gemini / Groq / OpenRouter / Ollama"]
    Backend <-->|"REST + WebSocket /ws"| Dashboard["Browser dashboard"]
```

## Components and Data Flow

The laptop is the sensing and collection node. OpenCV captures a horizontally mirrored webcam frame and MediaPipe Hand Landmarker detects up to one hand and returns 21 3D landmarks. The pipeline subtracts the wrist coordinates from every landmark and scales the result using the distance to landmark 9, the middle-finger metacarpophalangeal joint. This produces 42 x/y features that are less dependent on camera distance or absolute hand position.

The gesture classifier is a TensorFlow/Keras dense neural network with 128 and 64-unit ReLU layers and dropout. It predicts `open_palm`, `thumbs_up`, `thumb_down`, `one_finger_up`, `fist`, `thumb_left`, `thumb_right`, and `not_our_gesture`. Training combines HaGRID landmarks for five gestures and negative poses with team webcam recordings for the sideways-thumb gestures. A centroid-distance out-of-distribution check rejects poses too far from their class distribution. Predictions below 0.70 confidence or identified as negative/unknown are not published. Accepted labels are emitted only once per 1.5-second per-label cooldown.

Paho-MQTT publishes accepted events to `rishir/gesture` using QoS 1. Each JSON payload contains `label`, `confidence`, and an epoch timestamp. The pipeline also publishes retained `online`/`offline` status to `rishir/gesture/status` and defines an MQTT Last Will for unexpected shutdown or network loss.

The central processing node is a Node.js/Express TypeScript backend. It validates payloads, deduplicates QoS redelivery by `(label, timestamp)`, normalizes timestamps, debounces gestures, and maps each label to a Spotify action. A five-event rolling buffer supports ambiguous gestures. When confidence is low or a label is unknown, the backend sends the gesture sequence, active track, weather, and recent commands to an optional LLM; Gemini, Groq, OpenRouter, and Ollama are supported, with a local deterministic fallback.

The backend uses Spotify OAuth 2.0 Authorization Code with PKCE and no client secret. It persists and refreshes tokens, polls playback every ten seconds, controls volume/playback/liked songs, and synchronizes external Spotify changes. If no Spotify account or active device is available, a four-track simulation mode keeps the dashboard and MQTT processing usable. OpenWeatherMap supplies optional mood context.

The ESP32-S3 is the physical feedback node. ESP-IDF initializes NVS, station-mode Wi-Fi, ESP-MQTT, RMT, and a 20 ms FreeRTOS LED task. It connects over Wi-Fi and uses the same HiveMQ broker and `rishir` topic prefix. Credentials are stored locally in `esp32/main/credentials.h`. The board subscribes to `rishir/gesture` and `rishir/gesture/status`, parses valid labels, and flashes a WS2812 RGB LED on GPIO 48 for 500 ms:

- blue: next track
- purple: previous track
- white: play/pause
- green: liked song
- yellow: volume up
- orange: volume down
- pink: alert

The LED indicates connection state as well: blinking cyan while Wi-Fi/MQTT is unavailable, solid red when MQTT is connected but the detector is offline, and solid cyan when the detector is ready. The ESP32 publishes retained `rishir/esp32/status` with online/offline values and a retained MQTT Last Will.

The browser dashboard is framework-free HTML/CSS/TypeScript served by Express. It uses REST and WebSocket `/ws` updates to show Spotify playback, weather, gesture events, statistics, the five-item ambiguous buffer, LLM traces, ESP32 state, and acknowledgement fields when supplied by an ESP32 implementation. It also provides manual Spotify actions, threshold controls, weather overrides, and gesture simulation.

## Processing, Protocols, and Visualization

Key processing techniques are MediaPipe landmark extraction, feature normalization, TensorFlow/Keras classification, centroid out-of-distribution rejection, MQTT delivery, debounce/toggle protection, LLM fallback, and Spotify state polling. MQTT provides brokered communication between the laptop, backend, and ESP32. HTTP/REST and OAuth provide external API access, while WebSocket streams real-time state to the dashboard. Optional InfluxDB and Grafana components provide event retention and monitoring.

## Design Choices, Limitations, and Lessons

Normalized landmarks are preferable to raw webcam pixels because they reduce sensitivity to hand position and camera distance. HaGRID supplies diverse negative and gesture examples, while team recordings cover the two sideways-thumb classes absent from HaGRID. The 500 ms ESP32 LED also gives immediate local feedback independent of the browser.

The main limitation is data diversity: `thumb_left` and `thumb_right` were recorded from only one teammate, so accuracy is less reliable for users with different hand proportions or approaches to the pose. The public HiveMQ broker provides no authentication or topic privacy, and spoofed or malformed messages are possible. The camera is also affected by lighting, occlusion, and reconnection delays.

The delivered ESP32 firmware does not currently subscribe to backend `rishir/gesture/command` messages or publish `rishir/gesture/ack`; those topic paths are implemented in the backend for compatible ESP32 nodes, but the released board implementation is gesture-driven and LED-only. This should be integrated in future revisions if backend command feedback and acknowledgements are required.

Future improvements include collecting thumb data from several users and lighting conditions, enabling MQTT authentication/TLS, completing ESP32 command/ack handling, improving false-palm rejection, and adding persistent dashboard access control. Lessons learned include the importance of normalization, out-of-distribution guards, debouncing, retained status and Last Will messages, unique MQTT client IDs, and graceful fallback when external APIs are unavailable.

AI coding tools were used as development assistance for implementation and debugging. The team reviewed, tested, and integrated the code and is responsible for the final system and design choices.
