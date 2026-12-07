import type { Esp32CommandCode } from "./mqtt.js";

export const KNOWN_GESTURES = [
  "open_palm",
  "fist",
  "thumbs_up",
  "thumb_down",
  "thumb_left",
  "thumb_right",
  "one_finger_up",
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
  ledColor: string;
  label: string;
  isToggle?: boolean;
}

export const GESTURE_ACTION_MAP: Record<KnownGesture, GestureMappingEntry> = {
  thumb_right: {
    action: "next",
    esp32Command: "NEXT",
    ledColor: "blue",
    label: "Next track",
  },
  thumb_left: {
    action: "previous",
    esp32Command: "PREVIOUS",
    ledColor: "purple",
    label: "Previous track",
  },
  open_palm: {
    action: "play_pause",
    esp32Command: "PAUSE",
    ledColor: "white",
    label: "Pause / Play toggle",
    isToggle: true,
  },
  thumbs_up: {
    action: "liked",
    esp32Command: "LIKED",
    ledColor: "green",
    label: "Add to Liked Songs",
  },
  one_finger_up: {
    action: "volume_up",
    esp32Command: "VOLUME_UP",
    ledColor: "orange",
    label: "Volume up",
  },
  thumb_down: {
    action: "volume_down",
    esp32Command: "VOLUME_DOWN",
    ledColor: "orange",
    label: "Volume down",
  },
  fist: {
    action: "alert",
    esp32Command: "ALERT",
    ledColor: "pink",
    label: "Trigger alert / arm mode",
    isToggle: true,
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
      return "VOLUME_UP";
    case "volume_down":
      return "VOLUME_DOWN";
    case "alert":
      return "ALERT";
    case "playlist:focus":
    case "playlist:party":
    case "playlist:sleep":
      return "LLM_INFERRED";
  }
}
