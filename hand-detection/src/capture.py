import argparse
import sys
import time

import cv2

DEFAULT_CAMERA_INDICES = (0, 1)
WINDOW_NAME = "GestureSync - Stage 1: Webcam Feed"


def open_camera(candidate_indices=DEFAULT_CAMERA_INDICES):
    for index in candidate_indices:
        cap = cv2.VideoCapture(index)
        if not cap.isOpened():
            cap.release()
            continue

        ok, _ = cap.read()
        if not ok:
            cap.release()
            continue

        print(f"[capture] Using camera index {index}")
        return cap

    raise RuntimeError(
        f"Could not open any camera at indices {candidate_indices}. "
        "Check that no other application (Zoom, FaceTime, etc.) has the "
        "camera locked, and that the index is correct for this machine "
        "(try passing --camera 1 if you have both a built-in and an "
        "external camera)."
    )


def frames(camera_index=None):
    candidates = (camera_index,) if camera_index is not None else DEFAULT_CAMERA_INDICES
    cap = open_camera(candidates)
    try:
        while True:
            ok, frame = cap.read()
            if not ok:
                continue
            yield cv2.flip(frame, 1)
    finally:
        cap.release()


def main():
    parser = argparse.ArgumentParser(description="Stage 1 standalone test: live webcam feed.")
    parser.add_argument(
        "--camera", type=int, default=None,
        help="Camera index to use. Default: try 0, then 1.",
    )
    args = parser.parse_args()

    print("[capture] Starting Stage 1 standalone test. Press 'q' in the "
          "video window to quit.")

    frame_count = 0
    start_time = time.time()
    last_report = start_time

    for frame in frames(camera_index=args.camera):
        cv2.imshow(WINDOW_NAME, frame)
        frame_count += 1

        now = time.time()
        if now - last_report >= 2.0:
            fps = frame_count / (now - start_time)
            print(f"[capture] ~{fps:.1f} fps over {frame_count} frames")
            last_report = now

        if cv2.waitKey(1) & 0xFF == ord("q"):
            print("[capture] Quit requested.")
            break

    cv2.destroyAllWindows()


if __name__ == "__main__":
    sys.exit(main())
