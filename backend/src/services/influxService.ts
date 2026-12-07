import type { AppConfig } from "../config.js";
import type { Esp32State, GestureEvent } from "../interfaces/events.js";

function escapeTagValue(value: string): string {
  return value.replace(/([,=\s\\])/g, "\\$1");
}

function escapeFieldString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export function formatGestureEventLine(event: GestureEvent): string {
  const tags = [
    `gesture=${escapeTagValue(event.gesture || "unknown")}`,
    `action=${escapeTagValue(event.action || "none")}`,
    `source=${escapeTagValue(event.source)}`,
    `weather_condition=${escapeTagValue(event.weatherCondition || "Unknown")}`,
  ].join(",");

  const fields = [
    `confidence=${Number(event.confidence.toFixed(4))}`,
    `latency_ms=${Math.max(0, Math.round(event.latencyMs))}i`,
    `esp32_command="${escapeFieldString(event.esp32Command)}"`,
    `track_context="${escapeFieldString(event.trackContext)}"`,
  ].join(",");

  return `gesture_events,${tags} ${fields} ${Math.trunc(event.timestamp)}`;
}

export function formatEsp32StatusLine(state: Esp32State, timestampMs: number): string {
  const tags = [
    `device_id=${escapeTagValue(state.deviceId || "esp32-s3")}`,
    `led_state=${escapeTagValue(state.ledState || "IDLE")}`,
  ].join(",");

  const fields = [
    `online=${state.online ? 1 : 0}i`,
    `rssi=${state.rssi ?? 0}i`,
    `uptime_s=${state.uptimeSec ?? 0}i`,
  ].join(",");

  return `esp32_status,${tags} ${fields} ${Math.trunc(timestampMs)}`;
}

export function formatEsp32AckLine(
  command: string,
  latencyMs: number,
  timestampMs: number,
): string {
  const tags = `command=${escapeTagValue(command || "UNKNOWN")}`;
  const fields = `latency_ms=${Math.max(0, Math.round(latencyMs))}i`;
  return `esp32_ack,${tags} ${fields} ${Math.trunc(timestampMs)}`;
}

export class InfluxService {
  private connected = false;
  private readonly statusCallbacks: Array<(connected: boolean) => void> = [];

  constructor(private readonly config: AppConfig) {}

  isConnected(): boolean {
    return this.connected;
  }

  onStatusChange(cb: (connected: boolean) => void): void {
    this.statusCallbacks.push(cb);
  }

  async checkHealth(): Promise<boolean> {
    if (!this.config.influxUrl || !this.config.influxToken) {
      this.setConnected(false);
      return false;
    }

    try {
      const res = await fetch(`${this.config.influxUrl.replace(/\/$/, "")}/health`, {
        signal: AbortSignal.timeout(3000),
      });
      const ok = res.ok;
      this.setConnected(ok);
      return ok;
    } catch {
      this.setConnected(false);
      return false;
    }
  }

  async writeGestureEvent(event: GestureEvent): Promise<boolean> {
    return this.writeLine(formatGestureEventLine(event));
  }

  async writeEsp32Status(state: Esp32State, timestampMs = Date.now()): Promise<boolean> {
    return this.writeLine(formatEsp32StatusLine(state, timestampMs));
  }

  async writeEsp32Ack(
    command: string,
    latencyMs: number,
    timestampMs = Date.now(),
  ): Promise<boolean> {
    return this.writeLine(formatEsp32AckLine(command, latencyMs, timestampMs));
  }

  private async writeLine(lineProtocol: string): Promise<boolean> {
    if (!this.config.influxUrl || !this.config.influxToken) {
      return false;
    }

    const base = this.config.influxUrl.replace(/\/$/, "");
    const url = new URL(`${base}/api/v2/write`);
    url.searchParams.set("org", this.config.influxOrg);
    url.searchParams.set("bucket", this.config.influxBucket);
    url.searchParams.set("precision", "ms");

    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Token ${this.config.influxToken}`,
          "Content-Type": "text/plain; charset=utf-8",
        },
        body: lineProtocol,
        signal: AbortSignal.timeout(4000),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        console.warn(`[InfluxDB] Write failed (${res.status}): ${text}`);
        this.setConnected(false);
        return false;
      }
      this.setConnected(true);
      return true;
    } catch (err) {
      this.setConnected(false);
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[InfluxDB] Unreachable: ${msg}`);
      return false;
    }
  }

  private setConnected(next: boolean): void {
    if (this.connected === next) return;
    this.connected = next;
    for (const cb of this.statusCallbacks) {
      cb(next);
    }
  }
}
