import argparse
import sys
import time

import cv2
import mediapipe as mp
from mediapipe.tasks import python as mp_python
from mediapipe.tasks.python import vision

try:
    from src.capture import frames
except ImportError:
    from capture import frames

MODEL_PATH = "models/hand_landmarker.task"
NUM_LANDMARKS = 21
WINDOW_NAME = "GestureSync - Stage 2: Hand Landmarks"

HAND_CONNECTIONS = (
    (0, 1), (1, 2), (2, 3), (3, 4),
    (0, 5), (5, 6), (6, 7), (7, 8),
    (0, 9), (9, 10), (10, 11), (11, 12),
    (0, 13), (13, 14), (14, 15), (15, 16),
    (0, 17), (17, 18), (18, 19), (19, 20),
    (5, 9), (9, 13), (13, 17),
)


def create_landmarker(model_path=MODEL_PATH, num_hands=1):
    base_options = mp_python.BaseOptions(model_asset_path=model_path)
    options = vision.HandLandmarkerOptions(
        base_options=base_options,
        running_mode=vision.RunningMode.VIDEO,
        num_hands=num_hands,
    )
    return vision.HandLandmarker.create_from_options(options)


class MonotonicClockMs:

    def __init__(self):
        self._last = -1

    def next(self):
        now_ms = int(time.time() * 1000)
        if now_ms <= self._last:
            now_ms = self._last + 1
        self._last = now_ms
        return now_ms


def detect_hand(landmarker, frame_bgr, timestamp_ms):
    rgb_frame = cv2.cvtColor(frame_bgr, cv2.COLOR_BGR2RGB)
    mp_image = mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb_frame)
    result = landmarker.detect_for_video(mp_image, timestamp_ms)

    if not result.hand_landmarks:
        return None, result

    first_hand = result.hand_landmarks[0]
    raw = [(lm.x, lm.y, lm.z) for lm in first_hand]
    return raw, result


SCALE_REFERENCE_LANDMARK = 9


def normalize(raw_landmarks):
    wrist_x, wrist_y, _wrist_z = raw_landmarks[0]
    relative = [(x - wrist_x, y - wrist_y) for x, y, _z in raw_landmarks]

    ref_x, ref_y = relative[SCALE_REFERENCE_LANDMARK]
    scale = (ref_x ** 2 + ref_y ** 2) ** 0.5
    if scale < 1e-6:
        scale = 1.0

    flat = []
    for x, y in relative:
        flat.extend((x / scale, y / scale))
    return flat


def draw_landmarks(frame_bgr, raw_landmarks):
    height, width = frame_bgr.shape[:2]
    points = [(int(x * width), int(y * height)) for x, y, _ in raw_landmarks]

    for start_idx, end_idx in HAND_CONNECTIONS:
        cv2.line(frame_bgr, points[start_idx], points[end_idx], (255, 255, 255), 1)

    for point in points:
        cv2.circle(frame_bgr, point, 4, (0, 255, 0), -1)

    return frame_bgr


def main():
    parser = argparse.ArgumentParser(description="Stage 2 standalone test: hand landmarks.")
    parser.add_argument("--camera", type=int, default=None, help="Camera index. Default: try 0, then 1.")
    args = parser.parse_args()

    print("[landmarks] Starting Stage 2 standalone test. Press 'q' to quit.")
    landmarker = create_landmarker()
    clock = MonotonicClockMs()

    try:
        for frame in frames(camera_index=args.camera):
            timestamp_ms = clock.next()
            raw, _ = detect_hand(landmarker, frame, timestamp_ms)

            if raw is not None:
                normalized = normalize(raw)
                draw_landmarks(frame, raw)
                wrist_after_normalization = tuple(round(v, 3) for v in normalized[0:3])
                print(
                    f"[landmarks] hand detected | wrist (should read ~0,0,0): "
                    f"{wrist_after_normalization} | vector length: {len(normalized)}"
                )
            else:
                cv2.putText(
                    frame, "No hand detected", (10, 30),
                    cv2.FONT_HERSHEY_SIMPLEX, 1, (0, 0, 255), 2,
                )

            cv2.imshow(WINDOW_NAME, frame)

            if cv2.waitKey(1) & 0xFF == ord("q"):
                print("[landmarks] Quit requested.")
                break
    finally:
        landmarker.close()
        cv2.destroyAllWindows()


if __name__ == "__main__":
    sys.exit(main())
