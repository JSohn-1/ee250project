import type { Esp32CommandCode } from "./mqtt.js";

export const KNOWN_GESTURES = [
  "swipe_right",
  "swipe_left",
  "open_palm",
  "thumbs_up",
  "two_fingers_up",
  "two_fingers_down",
  "fist",
] as const;

export type KnownGesture = (typeof KNOWN_GESTURES)[number];

export const LLM_ALLOWED_ACTIONS = [
  "next",
  "previous",
  "pause",
  "volume_up",
  "volume_down",
  "liked",
  "playlist:focus",
  "playlist:party",
  "playlist:sleep",
] as const;

export type LLMAllowedAction = (typeof LLM_ALLOWED_ACTIONS)[number];

export type SpotifyAction =
  | LLMAllowedAction
  | "play"
  | "play_pause"
  | "alert";

export interface GestureMappingEntry {
  action: SpotifyAction;
  esp32Command: Esp32CommandCode;
  label: string;
}

export const GESTURE_ACTION_MAP: Record<KnownGesture, GestureMappingEntry> = {
  swipe_right: {
    action: "next",
    esp32Command: "NEXT",
    label: "Next track",
  },
  swipe_left: {
    action: "previous",
    esp32Command: "PREVIOUS",
    label: "Previous track",
  },
  open_palm: {
    action: "play_pause",
    esp32Command: "PAUSE",
    label: "Pause / Play toggle",
  },
  thumbs_up: {
    action: "liked",
    esp32Command: "LIKED",
    label: "Add to Liked Songs",
  },
  two_fingers_up: {
    action: "volume_up",
    esp32Command: "VOLUME",
    label: "Volume up",
  },
  two_fingers_down: {
    action: "volume_down",
    esp32Command: "VOLUME",
    label: "Volume down",
  },
  fist: {
    action: "alert",
    esp32Command: "ALERT",
    label: "Trigger alert / arm mode",
  },
};

export function isKnownGesture(gesture: string): gesture is KnownGesture {
  return Object.prototype.hasOwnProperty.call(GESTURE_ACTION_MAP, gesture);
}

export function resolveEsp32Command(
  action: SpotifyAction,
  source: "model" | "llm" | "manual",
  isPlayingAfterAction?: boolean,
): Esp32CommandCode {
  if (source === "llm") {
    return "LLM_INFERRED";
  }

  switch (action) {
    case "next":
      return "NEXT";
    case "previous":
      return "PREVIOUS";
    case "play":
      return "PLAY";
    case "pause":
      return "PAUSE";
    case "play_pause":
      return isPlayingAfterAction ? "PLAY" : "PAUSE";
    case "liked":
      return "LIKED";
    case "volume_up":
    case "volume_down":
      return "VOLUME";
    case "alert":
      return "ALERT";
    case "playlist:focus":
    case "playlist:party":
    case "playlist:sleep":
      return "LLM_INFERRED";
  }
}
