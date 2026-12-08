import argparse
import sys
import time

import cv2
import numpy as np
from tensorflow import keras

try:
    from src.capture import frames
    from src.landmarks import MonotonicClockMs, create_landmarker, detect_hand, draw_landmarks, normalize
    from src import gesture_output
    from src.gesture_output import emit_gesture
except ImportError:
    from capture import frames
    from landmarks import MonotonicClockMs, create_landmarker, detect_hand, draw_landmarks, normalize
    import gesture_output
    from gesture_output import emit_gesture

MODEL_PATH = "models/model.h5"
LABELS_PATH = "models/label_classes.npy"
CENTROIDS_PATH = "models/centroids.npy"
OOD_THRESHOLDS_PATH = "models/ood_thresholds.npy"
DEFAULT_CONFIDENCE_THRESHOLD = 0.70
DEFAULT_COOLDOWN_SECONDS = 1.5
NEGATIVE_LABEL = "not_our_gesture"
WINDOW_NAME = "GestureSync - Stage 3C: Live Inference"


def load_classifier(model_path=MODEL_PATH, labels_path=LABELS_PATH,
                     centroids_path=CENTROIDS_PATH, ood_thresholds_path=OOD_THRESHOLDS_PATH):
    model = keras.models.load_model(model_path)
    classes = np.load(labels_path, allow_pickle=True)
    centroids = np.load(centroids_path)
    ood_thresholds = np.load(ood_thresholds_path)
    return model, classes, centroids, ood_thresholds


def predict_gesture(model, classes, normalized_vector):
    x = np.asarray(normalized_vector, dtype="float32").reshape(1, -1)
    probs = model.predict(x, verbose=0)[0]
    best_index = int(np.argmax(probs))
    return str(classes[best_index]), float(probs[best_index])


def is_in_distribution(normalized_vector, label, classes, centroids, ood_thresholds):
    class_index = int(np.where(classes == label)[0][0])
    distance = float(np.linalg.norm(
        np.asarray(normalized_vector, dtype="float32") - centroids[class_index]
    ))
    return distance <= float(ood_thresholds[class_index])


class GestureDebouncer:

    def __init__(self, cooldown_seconds=DEFAULT_COOLDOWN_SECONDS):
        self.cooldown_seconds = cooldown_seconds
        self._last_fired = {}

    def ready(self, label, now=None):
        now = time.time() if now is None else now
        last = self._last_fired.get(label)
        return last is None or (now - last) >= self.cooldown_seconds

    def mark_fired(self, label, now=None):
        self._last_fired[label] = time.time() if now is None else now


def process_prediction(label, confidence, debouncer,
                        threshold=DEFAULT_CONFIDENCE_THRESHOLD, now=None):
    now = time.time() if now is None else now

    if confidence < threshold:
        return "ambiguous"

    if not debouncer.ready(label, now):
        return "suppressed"

    debouncer.mark_fired(label, now)
    return "emitted"


def main():
    parser = argparse.ArgumentParser(description="Stage 3C standalone test: live gesture inference.")
    parser.add_argument("--camera", type=int, default=None, help="Camera index. Default: try 0, then 1.")
    parser.add_argument("--threshold", type=float, default=DEFAULT_CONFIDENCE_THRESHOLD,
                         help=f"Confidence threshold to act on an ANN prediction. Default: {DEFAULT_CONFIDENCE_THRESHOLD}.")
    parser.add_argument("--cooldown", type=float, default=DEFAULT_COOLDOWN_SECONDS,
                         help=f"Per-gesture debounce cooldown, in seconds. Default: {DEFAULT_COOLDOWN_SECONDS}.")
    args = parser.parse_args()

    print("[pipeline] Starting Stage 3C standalone test. Press 'q' to quit.")
    model, classes, centroids, ood_thresholds = load_classifier()
    landmarker = create_landmarker()
    clock = MonotonicClockMs()
    debouncer = GestureDebouncer(cooldown_seconds=args.cooldown)
    gesture_output.start()

    try:
        for frame in frames(camera_index=args.camera):
            timestamp_ms = clock.next()
            raw, _ = detect_hand(landmarker, frame, timestamp_ms)

            if raw is None:
                status_text, status_color = "No hand detected", (0, 0, 255)
            else:
                draw_landmarks(frame, raw)
                normalized = normalize(raw)
                label, confidence = predict_gesture(model, classes, normalized)

                if label == NEGATIVE_LABEL:
                    status_text, status_color = f"(not a gesture) ({confidence:.2f})", (160, 160, 160)
                elif not is_in_distribution(normalized, label, classes, centroids, ood_thresholds):
                    status_text, status_color = f"(unrecognized) {label}? ({confidence:.2f})", (160, 160, 160)
                else:
                    outcome = process_prediction(
                        label, confidence, debouncer, threshold=args.threshold
                    )
                    if outcome == "emitted":
                        emit_gesture(label, confidence)
                        status_text, status_color = f"EMIT: {label} ({confidence:.2f})", (0, 255, 0)
                    elif outcome == "suppressed":
                        status_text, status_color = f"(cooldown) {label} ({confidence:.2f})", (0, 200, 200)
                    else:
                        status_text, status_color = f"(ambiguous) {label} ({confidence:.2f})", (0, 165, 255)

            cv2.putText(frame, status_text, (10, 30),
                        cv2.FONT_HERSHEY_SIMPLEX, 0.8, status_color, 2)
            cv2.imshow(WINDOW_NAME, frame)

            if cv2.waitKey(1) & 0xFF == ord("q"):
                print("[pipeline] Quit requested.")
                break
    finally:
        landmarker.close()
        cv2.destroyAllWindows()
        gesture_output.close()


if __name__ == "__main__":
    sys.exit(main())
