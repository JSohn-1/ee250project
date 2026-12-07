"""
File written by Claude
Build an explicit negative-class dataset from HaGRID classes that are NOT
any of our 5 trained gestures -- labeled "not_our_gesture", so the softmax
itself learns a boundary against them instead of relying on a post-hoc
distance check. peace/ok/stop are deliberately excluded here (held out for
validation only, to test whether this generalizes to an unseen gesture).

Subsampled to roughly match our 5 real classes' per-class volume (~28k each)
rather than dumping in everything, to avoid "not_our_gesture" dominating
the training set.
"""
import csv
import json
import os
import random
import sys

NEGATIVE_CLASSES = [
    "call", "four", "grabbing", "grip", "hand_heart", "hand_heart2", "holy",
    "little_finger", "middle_finger", "mute", "no_gesture", "peace_inverted",
    "point", "rock", "stop_inverted", "take_picture", "three", "three2",
    "three3", "three_gun", "thumb_index", "thumb_index2", "timeout",
    "two_up", "two_up_inverted", "xsign",
]
NEGATIVE_LABEL = "not_our_gesture"
PER_CLASS_CAP = 1200  # ~1200 * 26 ~= 31k total, comparable to one real class's volume
SCALE_REFERENCE_LANDMARK = 9
MAX_ABS_VALUE = 5.0

random.seed(42)


def csv_header():
    columns = []
    for i in range(21):
        columns.extend([f"lm{i}_x", f"lm{i}_y"])
    columns.append("label")
    return columns


def normalize_xy(points):
    wrist_x, wrist_y = points[0]
    relative = [(x - wrist_x, y - wrist_y) for x, y in points]
    ref_x, ref_y = relative[SCALE_REFERENCE_LANDMARK]
    scale = (ref_x ** 2 + ref_y ** 2) ** 0.5
    if scale < 1e-6:
        return None
    flat = []
    for x, y in relative:
        flat.extend((x / scale, y / scale))
    return flat


def load_vectors_for_class(annotations_dir, hagrid_class):
    vectors = []
    for split in ("train", "test"):
        path = os.path.join(annotations_dir, split, f"{hagrid_class}.json")
        with open(path) as f:
            data = json.load(f)
        for entry in data.values():
            labels = entry.get("labels") or []
            hand_landmarks = entry.get("hand_landmarks") or []
            for label, hand in zip(labels, hand_landmarks):
                if label != hagrid_class or not hand or len(hand) != 21:
                    continue
                vector = normalize_xy(hand)
                if vector is None or max(abs(v) for v in vector) > MAX_ABS_VALUE:
                    continue
                vectors.append(vector)
    return vectors


def main():
    annotations_dir, output_csv = sys.argv[1], sys.argv[2]

    with open(output_csv, "w", newline="") as f:
        writer = csv.writer(f)
        writer.writerow(csv_header())

        total_written = 0
        for hagrid_class in NEGATIVE_CLASSES:
            vectors = load_vectors_for_class(annotations_dir, hagrid_class)
            if len(vectors) > PER_CLASS_CAP:
                vectors = random.sample(vectors, PER_CLASS_CAP)
            for v in vectors:
                writer.writerow(v + [NEGATIVE_LABEL])
            total_written += len(vectors)
            print(f"  {hagrid_class:<16} contributed {len(vectors)}")

    print(f"\nTotal '{NEGATIVE_LABEL}' rows: {total_written}")
    print(f"Wrote {output_csv}")


if __name__ == "__main__":
    sys.exit(main())
