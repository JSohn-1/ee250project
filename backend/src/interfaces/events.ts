import type { Esp32CommandCode } from "./mqtt.js";

export type EventSource = "model" | "llm" | "manual";

export interface WeatherState {
  city: string;
  condition: string;
  description: string;
  tempF: number;
  icon: string;
  source: "openweathermap" | "override" | "fallback";
  updatedAt: number;
}

export interface SpotifyPlaybackState {
  connected: boolean;
  simulationMode: boolean;
  userDisplayName: string | null;
  trackName: string;
  artistName: string;
  albumName: string;
  albumArtUrl: string | null;
  contextLabel: string;
  isPlaying: boolean;
  volumePercent: number;
  likedCurrentTrack: boolean;
  deviceName: string | null;
  updatedAt: number;
}

export interface LLMInferenceTrace {
  provider: string;
  model: string;
  systemPrompt: string;
  userPrompt: string;
  rawResponse: string;
  parsedAction: string;
  latencyMs: number;
  usedFallbackMock: boolean;
  timestamp: number;
}

export interface GestureEvent {
  id: string;
  timestamp: number;
  gesture: string;
  confidence: number;
  action: string;
  esp32Command: Esp32CommandCode;
  ledColor?: string;
  source: EventSource;
  weatherCondition: string;
  trackContext: string;
  latencyMs: number;
  debounced: boolean;
  ackReceived: boolean;
  ackLatencyMs?: number;
  llmTrace?: LLMInferenceTrace;
}

export interface Esp32State {
  online: boolean;
  deviceId: string;
  ip: string | null;
  tempC: number | null;
  ledState: string;
  ledColor: string | null;
  lastCommand: Esp32CommandCode | null;
  lastAckCommand: string | null;
  lastAckLatencyMs: number | null;
  lastHeartbeatAt: number | null;
  rssi: number | null;
  uptimeSec: number | null;
  volume: number | null;
  lastButtonPressedAt: number | null;
}

export interface ServiceHealth {
  mqttConnected: boolean;
  mqttUrl: string;
  mqttTopicPrefix: string;
  pipelineOnline: boolean;
  pipelineStatusUpdatedAt: number | null;
  spotifyConnected: boolean;
  influxConnected: boolean;
  weatherConfigured: boolean;
  llmProvider: string;
  armedMode: boolean;
}

export interface SystemStats {
  totalEvents: number;
  modelCount: number;
  llmCount: number;
  manualCount: number;
  averageConfidence: number;
  gestureCounts: Record<string, number>;
}

export interface SystemSnapshot {
  health: ServiceHealth;
  config: {
    confidenceThreshold: number;
    gestureBufferSize: number;
    debounceMs: number;
  };
  weather: WeatherState;
  spotify: SpotifyPlaybackState;
  esp32: Esp32State;
  gestureBuffer: string[];
  recentCommands: string[];
  lastLlmTrace: LLMInferenceTrace | null;
  events: GestureEvent[];
  stats: SystemStats;
}

export type WsServerMessage =
  | { type: "init"; data: SystemSnapshot }
  | { type: "gesture_event"; data: GestureEvent }
  | { type: "spotify_state"; data: SpotifyPlaybackState }
  | { type: "weather_update"; data: WeatherState }
  | { type: "esp32_status"; data: Esp32State }
  | { type: "health_update"; data: ServiceHealth }
  | { type: "buffer_update"; data: { gestureBuffer: string[]; recentCommands: string[] } }
  | { type: "stats_update"; data: SystemStats }
  | { type: "config_update"; data: { confidenceThreshold: number; gestureBufferSize: number; debounceMs: number } }
  | { type: "error"; data: { message: string } };

export type WsClientMessage =
  | { type: "simulate_gesture"; gesture: string; confidence: number; bypassDebounce?: boolean }
  | { type: "spotify_action"; action: string }
  | { type: "weather_override"; condition: string; tempF: number }
  | { type: "weather_refresh" }
  | { type: "clear_buffer" }
  | { type: "toggle_arm" }
  | { type: "set_threshold"; confidenceThreshold: number };
