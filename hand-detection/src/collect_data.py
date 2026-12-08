"""
File written by Claude
Stage 3A: Labeled gesture data collection (webcam).

Records normalized 42-number hand landmark vectors to a CSV file, one
gesture class at a time. The label for every row comes from the
--label flag you pass before recording -- you tell the script what
you're about to perform, then perform it, so every frame written during
that run is ground-truth labeled by construction.

Only thumb_left and thumb_right are recorded here. They are the only
gestures HaGRID doesn't have, so your webcam recordings are their only
training data. The other 5 gestures (open_palm, thumbs_up, thumb_down,
one_finger_up, fist) and the not_our_gesture class are trained ONLY from
HaGRID (data/gestures_hagrid*.csv, built by claude-scripts/convert_hagrid*.py),
so there is nothing to record for them.

Usage (from the repo root, hand-detection/):
    .venv/bin/python src/collect_data.py --label thumb_left
    .venv/bin/python src/collect_data.py --label thumb_right
    .venv/bin/python src/collect_data.py --summary      # rows per label, no camera

Protocol per gesture:
    1. A short on-screen countdown gives you time to get into position.
    2. Recording then runs, writing one CSV row per frame that has a
       confident hand detection, until --target samples are collected
       (or you press 'q' to stop early).
    3. Only frames with a detected hand are written -- frames with no
       hand are skipped, not recorded as garbage rows.
    4. Vary your hand's distance, angle, and position slightly while
       holding the gesture -- don't stay frozen.

There's no "idle"/no-gesture class to record here either. A hand that
isn't making one of the 7 gestures is handled two ways, neither of which
needs webcam data: the model is trained on a not_our_gesture class built
from 26 other HaGRID gestures, and src/pipeline.py also rejects inputs
that sit too far from the training examples of the class the model
picked (the "Out-of-distribution guard" in train_gesture_model.ipynb,
calibrated from the training data -- mostly HaGRID).

Run once per label. Writes are append-only, so re-running for a class
tops it up without erasing previous samples for that class or any other.
"""
import argparse
import csv
import os
import sys
import time
from collections import Counter

import cv2

try:
    from src.capture import frames
    from src.landmarks import MonotonicClockMs, create_landmarker, detect_hand, draw_landmarks, normalize
except ImportError:
    from capture import frames
    from landmarks import MonotonicClockMs, create_landmarker, detect_hand, draw_landmarks, normalize

GESTURE_LABELS = (
    "thumb_left",
    "thumb_right",
)
# thumb_left / thumb_right: a loose fist with the thumb extended sideways
# (to your own left / right; the preview is mirrored, so that's the same
# side of the window). HaGRID has no sideways-thumb gesture, so these
# recordings are the ONLY training data for these two classes. Vary
# distance, angle, position, and lighting while recording -- several
# shorter sessions in different conditions beat one long one.
#
# Must match OWN_DATA_LABELS in notebooks/train_gesture_model.ipynb,
# which is the list of labels training actually reads from gestures.csv.

DEFAULT_CSV_PATH = "data/gestures.csv"
DEFAULT_TARGET = 350  # matches the current thumb_left / thumb_right recordings
DEFAULT_COUNTDOWN_SECONDS = 3
SAFETY_TIMEOUT_SECONDS = 90  # abort a stuck run instead of looping forever
WINDOW_NAME = "GestureSync - Stage 3A: Data Collection"


def csv_header():
    columns = []
    for i in range(21):
        columns.extend([f"lm{i}_x", f"lm{i}_y"])
    columns.append("label")
    return columns


def ensure_csv_with_header(csv_path):
    os.makedirs(os.path.dirname(csv_path) or ".", exist_ok=True)
    file_is_new_or_empty = not os.path.exists(csv_path) or os.path.getsize(csv_path) == 0
    if file_is_new_or_empty:
        with open(csv_path, "w", newline="") as f:
            writer = csv.writer(f)
            writer.writerow(csv_header())


def summarize(csv_path):
    """Print per-class row counts from the CSV, without touching the camera."""
    if not os.path.exists(csv_path):
        print(f"[collect_data] No dataset yet at {csv_path}.")
        return

    counts = Counter()
    with open(csv_path, newline="") as f:
        reader = csv.DictReader(f)
        for row in reader:
            counts[row["label"]] += 1

    print(f"[collect_data] Sample counts in {csv_path}:")
    for label in GESTURE_LABELS:
        print(f"  {label:<18} {counts.get(label, 0)}")
    unused_labels = sorted(set(counts) - set(GESTURE_LABELS))
    if unused_labels:
        print("  Other labels (ignored by training -- only thumb_left / thumb_right are used):")
        for label in unused_labels:
            print(f"    {label:<16} {counts[label]}")
    used = sum(counts.get(label, 0) for label in GESTURE_LABELS)
    print(f"  {'USED BY TRAINING':<18} {used}")
    print(f"  {'TOTAL ROWS IN FILE':<18} {sum(counts.values())}")


def run_collection(label, csv_path, target, countdown_seconds, camera_index=None):
    ensure_csv_with_header(csv_path)

    landmarker = create_landmarker()
    clock = MonotonicClockMs()
    collected = 0
    start_time = time.time()
    recording_started_at = None

    print(f"[collect_data] Collecting label='{label}', target={target} samples.")
    print("[collect_data] Get into position during the countdown. Press 'q' to stop early.")

    try:
        with open(csv_path, "a", newline="") as f:
            writer = csv.writer(f)

            for frame in frames(camera_index=camera_index):
                now = time.time()
                elapsed = now - start_time

                if now - start_time > SAFETY_TIMEOUT_SECONDS:
                    print(f"[collect_data] Safety timeout hit ({SAFETY_TIMEOUT_SECONDS}s) "
                          f"with only {collected}/{target} samples. Stopping -- check "
                          "lighting/hand visibility and re-run to top up this class.")
                    break

                timestamp_ms = clock.next()
                raw, _ = detect_hand(landmarker, frame, timestamp_ms)

                in_countdown = elapsed < countdown_seconds
                if in_countdown:
                    if raw is not None:
                        draw_landmarks(frame, raw)
                    seconds_left = countdown_seconds - elapsed
                    cv2.putText(frame, f"Get ready: {label}", (10, 30),
                                cv2.FONT_HERSHEY_SIMPLEX, 0.8, (0, 255, 255), 2)
                    cv2.putText(frame, f"{seconds_left:0.1f}", (10, 80),
                                cv2.FONT_HERSHEY_SIMPLEX, 1.5, (0, 255, 255), 3)
                else:
                    if recording_started_at is None:
                        recording_started_at = now
                        print("[collect_data] Recording started.")

                    if raw is not None:
                        draw_landmarks(frame, raw)
                        normalized = normalize(raw)
                        writer.writerow(normalized + [label])
                        collected += 1

                    cv2.putText(frame, f"{label}: {collected}/{target}", (10, 30),
                                cv2.FONT_HERSHEY_SIMPLEX, 0.8, (0, 255, 0), 2)

                cv2.imshow(WINDOW_NAME, frame)

                key = cv2.waitKey(1) & 0xFF
                if key == ord("q"):
                    print("[collect_data] Quit requested.")
                    break

                if not in_countdown and collected >= target:
                    print(f"[collect_data] Target reached: {collected} samples.")
                    break
    finally:
        landmarker.close()
        cv2.destroyAllWindows()

    return collected


def main():
    parser = argparse.ArgumentParser(description="Stage 3A: collect labeled gesture samples.")
    parser.add_argument("--label", choices=GESTURE_LABELS, help="Gesture class to record.")
    parser.add_argument("--target", type=int, default=DEFAULT_TARGET,
                         help=f"Samples to collect this run. Default: {DEFAULT_TARGET}.")
    parser.add_argument("--countdown", type=float, default=DEFAULT_COUNTDOWN_SECONDS,
                         help=f"Seconds to prepare before recording starts. Default: {DEFAULT_COUNTDOWN_SECONDS}.")
    parser.add_argument("--output", default=DEFAULT_CSV_PATH,
                         help=f"CSV path to append to. Default: {DEFAULT_CSV_PATH}.")
    parser.add_argument("--camera", type=int, default=None, help="Camera index. Default: try 0, then 1.")
    parser.add_argument("--summary", action="store_true",
                         help="Print per-class sample counts and exit (no camera used).")
    args = parser.parse_args()

    if args.summary:
        summarize(args.output)
        return

    if not args.label:
        parser.error("--label is required unless --summary is passed. "
                     f"Choose from: {', '.join(GESTURE_LABELS)}")

    run_collection(
        label=args.label,
        csv_path=args.output,
        target=args.target,
        countdown_seconds=args.countdown,
        camera_index=args.camera,
    )
    summarize(args.output)


if __name__ == "__main__":
    sys.exit(main())
