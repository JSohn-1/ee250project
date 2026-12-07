export function buildMqttTopics(
  prefix = "rishir",
  overrides?: {
    commandTopic?: string;
    esp32StatusTopic?: string;
    esp32AckTopic?: string;
  },
) {
  const clean = prefix.trim().replace(/^\/+|\/+$/g, "") || "rishir";
  return {
    GESTURE: `${clean}/gesture`,
    GESTURE_STATUS: `${clean}/gesture/status`,
    GESTURE_WILDCARD: `${clean}/gesture/#`,
    ESP32_WILDCARD: `${clean}/esp32/#`,
    ESP32_STATUS: `${clean}/esp32/status`,
    ESP32_IP: `${clean}/esp32/ip`,
    ESP32_TEMP: `${clean}/esp32/temp`,
    ESP32_RSSI: `${clean}/esp32/rssi`,
    ESP32_UPTIME: `${clean}/esp32/uptime`,
    ESP32_BUTTON: `${clean}/esp32/button`,
    COMMAND: overrides?.commandTopic || `${clean}/gesture/command`,
    COMMAND_STATUS: overrides?.esp32StatusTopic || `${clean}/gesture/status`,
    COMMAND_ACK: overrides?.esp32AckTopic || `${clean}/gesture/ack`,
  } as const;
}

export type MqttTopicSet = ReturnType<typeof buildMqttTopics>;

export type Esp32CommandCode =
  | "NEXT"
  | "PREVIOUS"
  | "PAUSE"
  | "PLAY"
  | "LIKED"
  | "VOLUME_UP"
  | "VOLUME_DOWN"
  | "ALERT"
  | "ARM"
  | "LLM_INFERRED";

export interface DetectedGesturePayload {
  label?: string;
  gesture?: string;
  confidence: number;
  timestamp?: number;
}

export interface Esp32CommandPayload {
  command: Esp32CommandCode;
  action: string;
  source: "model" | "llm" | "manual";
  gesture?: string;
  ledColor?: string;
  volume?: number;
  armed?: boolean;
  timestamp: number;
}

export interface Esp32StatusPayload {
  deviceId?: string;
  status?: string;
  ledState?: string;
  pcb_led?: boolean;
  rgb_led?: boolean;
  led?: boolean;
  volume?: number;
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
  callback: (topic: string, payload: Buffer, packetRetain?: boolean) => void | Promise<void>;
}
