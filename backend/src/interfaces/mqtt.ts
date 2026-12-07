export const MQTT_TOPICS = {
  DETECTED: "rishir/gesture/detected",
  COMMAND: "rishir/gesture/command",
  STATUS: "rishir/gesture/status",
  ACK: "rishir/gesture/ack",
} as const;

export type MqttTopic = (typeof MQTT_TOPICS)[keyof typeof MQTT_TOPICS];

export type Esp32CommandCode =
  | "NEXT"
  | "PREVIOUS"
  | "PAUSE"
  | "PLAY"
  | "LIKED"
  | "VOLUME"
  | "ALERT"
  | "LLM_INFERRED";

export interface DetectedGesturePayload {
  gesture: string;
  confidence: number;
  timestamp?: number;
  rawScores?: Record<string, number>;
}

export interface Esp32CommandPayload {
  command: Esp32CommandCode;
  action: string;
  source: "model" | "llm" | "manual";
  gesture?: string;
  volume?: number;
  armed?: boolean;
  timestamp: number;
}

export interface Esp32StatusPayload {
  deviceId?: string;
  status?: string;
  ledState?: string;
  rssi?: number;
  uptimeSec?: number;
  timestamp?: number;
}

export interface Esp32AckPayload {
  command: string;
  status?: string;
  latencyMs?: number;
  timestamp?: number;
}

export interface MQTTListener {
  topic: string;
  qos?: 0 | 1 | 2;
  callback: (topic: string, payload: Buffer) => void | Promise<void>;
}
