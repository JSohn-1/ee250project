"""
File written by Claude
One-time conversion: HaGRID's auto-annotated MediaPipe landmarks (2D, full-
image-normalized, per https://github.com/hukenovs/hagrid) -> our own
42-feature (wrist-relative, scale-normalized x,y) CSV schema.

Usage: python convert_hagrid.py <annotations_dir> <output_csv>
  annotations_dir should contain train/<class>.json and test/<class>.json
  for each HaGRID class in CLASS_MAP below.
"""
import csv
import json
import os
import sys

CLASS_MAP = {
    "fist": "fist",
    "palm": "open_palm",
    "like": "thumbs_up",
    "dislike": "thumb_down",
    "one": "one_finger_up",
}

SCALE_REFERENCE_LANDMARK = 9
MAX_ABS_VALUE = 5.0  # HaGRID's auto-annotation is unverified; a small fraction of
# entries have a badly-placed landmark 9 that blows up the scale division.
# Our own webcam recordings stay well under this.


def csv_header():
    columns = []
    for i in range(21):
        columns.extend([f"lm{i}_x", f"lm{i}_y"])
    columns.append("label")
    return columns


def normalize_xy(points):
    """Same convention as src/landmarks.py normalize(), but input is
    already a list of 21 [x, y] pairs (HaGRID has no z)."""
    wrist_x, wrist_y = points[0]
    relative = [(x - wrist_x, y - wrist_y) for x, y in points]

    ref_x, ref_y = relative[SCALE_REFERENCE_LANDMARK]
    scale = (ref_x ** 2 + ref_y ** 2) ** 0.5
    if scale < 1e-6:
        return None  # degenerate -- skip rather than divide by ~0

    flat = []
    for x, y in relative:
        flat.extend((x / scale, y / scale))
    return flat


def convert_split(annotations_dir, split, hagrid_class, our_label, writer):
    path = os.path.join(annotations_dir, split, f"{hagrid_class}.json")
    with open(path) as f:
        data = json.load(f)

    written = 0
    skipped_no_match = 0
    skipped_degenerate = 0
    skipped_outlier = 0

    for entry in data.values():
        labels = entry.get("labels") or []
        hand_landmarks = entry.get("hand_landmarks") or []

        for label, hand in zip(labels, hand_landmarks):
            if label != hagrid_class:
                continue
            if not hand or len(hand) != 21:
                skipped_no_match += 1
                continue
            vector = normalize_xy(hand)
            if vector is None:
                skipped_degenerate += 1
                continue
            if max(abs(v) for v in vector) > MAX_ABS_VALUE:
                skipped_outlier += 1
                continue
            writer.writerow(vector + [our_label])
            written += 1

    return written, skipped_no_match, skipped_degenerate, skipped_outlier


def main():
    annotations_dir, output_csv = sys.argv[1], sys.argv[2]

    with open(output_csv, "w", newline="") as f:
        writer = csv.writer(f)
        writer.writerow(csv_header())

        for hagrid_class, our_label in CLASS_MAP.items():
            total_written = 0
            for split in ("train", "test"):
                written, no_match, degenerate, outlier = convert_split(
                    annotations_dir, split, hagrid_class, our_label, writer
                )
                total_written += written
                print(f"  {hagrid_class}->{our_label} [{split}]: wrote {written} "
                      f"(skipped: {no_match} malformed, {degenerate} degenerate, {outlier} outlier)")
            print(f"{hagrid_class}->{our_label} TOTAL: {total_written}")

    print(f"\nWrote combined CSV to {output_csv}")


if __name__ == "__main__":
    sys.exit(main())
