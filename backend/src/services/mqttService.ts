import fs from "node:fs";
import mqtt, { type IClientOptions, type MqttClient } from "mqtt";
import type { AppConfig } from "../config.js";
import {
  buildMqttTopics,
  type DetectedGesturePayload,
  type Esp32CommandPayload,
  type MQTTListener,
  type MqttTopicSet,
} from "../interfaces/mqtt.js";

export function mqttTopicMatches(pattern: string, topic: string): boolean {
  if (pattern === topic) return true;
  const patternParts = pattern.split("/");
  const topicParts = topic.split("/");

  for (let i = 0; i < patternParts.length; i += 1) {
    const p = patternParts[i];
    if (p === "#") {
      return true;
    }
    if (i >= topicParts.length) {
      return false;
    }
    if (p !== "+" && p !== topicParts[i]) {
      return false;
    }
  }
  return patternParts.length === topicParts.length;
}

export class MqttService {
  private client: MqttClient | null = null;
  private connected = false;
  private readonly topics: MqttTopicSet;
  private readonly listeners: MQTTListener[] = [];
  private readonly connectionCallbacks: Array<(connected: boolean) => void> =
    [];

  constructor(private readonly config: AppConfig) {
    this.topics = buildMqttTopics(config.mqttTopicPrefix, {
      commandTopic: config.mqttCommandTopic,
      esp32StatusTopic: config.mqttEsp32StatusTopic,
      esp32AckTopic: config.mqttEsp32AckTopic,
    });
  }

  getTopics(): MqttTopicSet {
    return this.topics;
  }

  isConnected(): boolean {
    return this.connected;
  }

  onConnectionChange(cb: (connected: boolean) => void): void {
    this.connectionCallbacks.push(cb);
  }

  registerListener(listener: MQTTListener): void {
    this.listeners.push(listener);
    if (this.client && this.connected) {
      this.client.subscribe(listener.topic, { qos: listener.qos ?? 0 });
    }
  }

  async connect(): Promise<void> {
    if (this.client) return;

    const options: IClientOptions = {
      clientId: this.config.mqttClientId,
      reconnectPeriod: 3000,
      connectTimeout: 8000,
      keepalive: 60,
      clean: true,
    };

    if (this.config.mqttUsername) {
      options.username = this.config.mqttUsername;
    }
    if (this.config.mqttPassword) {
      options.password = this.config.mqttPassword;
    }

    if (this.config.mqttUrl.startsWith("mqtts://")) {
      options.rejectUnauthorized = this.config.mqttRejectUnauthorized;
      if (this.config.mqttCaPath && fs.existsSync(this.config.mqttCaPath)) {
        options.ca = fs.readFileSync(this.config.mqttCaPath);
      }
      if (this.config.mqttCertPath && fs.existsSync(this.config.mqttCertPath)) {
        options.cert = fs.readFileSync(this.config.mqttCertPath);
      }
      if (this.config.mqttKeyPath && fs.existsSync(this.config.mqttKeyPath)) {
        options.key = fs.readFileSync(this.config.mqttKeyPath);
      }
    }

    const client = mqtt.connect(this.config.mqttUrl, options);
    this.client = client;

    client.on("connect", () => {
      this.setConnected(true);
      console.log(
        `[MQTT] Connected to ${this.config.mqttUrl} as ${this.config.mqttClientId}`,
      );
      this.subscribeRegisteredTopics(client);
    });

    client.on("reconnect", () => {
      console.log(`[MQTT] Reconnecting to ${this.config.mqttUrl}...`);
    });

    client.on("close", () => {
      if (this.connected) {
        console.warn("[MQTT] Connection closed");
      }
      this.setConnected(false);
    });

    client.on("offline", () => {
      this.setConnected(false);
    });

    client.on("error", (err) => {
      console.warn(`[MQTT] Client error: ${err.message}`);
    });

    client.on("message", (topic, payload, packet) => {
      const retain = Boolean(
        (packet as { retain?: boolean } | undefined)?.retain,
      );
      for (const listener of this.listeners) {
        if (mqttTopicMatches(listener.topic, topic)) {
          Promise.resolve(listener.callback(topic, payload, retain)).catch(
            (err) => {
              console.error(`[MQTT] Listener error on ${topic}:`, err);
            },
          );
        }
      }
    });
  }

  publishCommand(payload: Esp32CommandPayload): boolean {
    return this.publishJson(this.topics.COMMAND, payload, 0);
  }

  publishDetectedGesture(payload: DetectedGesturePayload): boolean {
    const label = payload.label ?? payload.gesture ?? "unknown";
    const wirePayload = {
      label,
      confidence: Number(payload.confidence.toFixed(4)),
      timestamp:
        payload.timestamp !== undefined
          ? payload.timestamp
          : Number((Date.now() / 1000).toFixed(6)),
    };
    return this.publishJson(this.topics.GESTURE, wirePayload, 1);
  }

  private publishJson(topic: string, data: unknown, qos: 0 | 1): boolean {
    if (!this.client || !this.connected) {
      return false;
    }
    this.client.publish(topic, JSON.stringify(data), { qos }, (err) => {
      if (err) {
        console.warn(`[MQTT] Failed publishing to ${topic}: ${err.message}`);
      }
    });
    return true;
  }

  async close(): Promise<void> {
    if (!this.client) return;
    const client = this.client;
    this.client = null;
    this.setConnected(false);
    await new Promise<void>((resolve) => {
      client.end(true, {}, () => resolve());
    });
  }

  private subscribeRegisteredTopics(client: MqttClient): void {
    const seen = new Set<string>();
    for (const listener of this.listeners) {
      if (seen.has(listener.topic)) continue;
      seen.add(listener.topic);
      client.subscribe(listener.topic, { qos: listener.qos ?? 0 }, (err) => {
        if (err) {
          console.warn(
            `[MQTT] Failed to subscribe to ${listener.topic}: ${err.message}`,
          );
        } else {
          console.log(
            `[MQTT] Subscribed to ${listener.topic} (QoS ${listener.qos ?? 0})`,
          );
        }
      });
    }
  }

  private setConnected(next: boolean): void {
    if (this.connected === next) return;
    this.connected = next;
    for (const cb of this.connectionCallbacks) {
      cb(next);
    }
  }
}
