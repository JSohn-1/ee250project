import type { Server } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import type {
  WsClientMessage,
  WsServerMessage,
} from "../interfaces/events.js";
import type { SpotifyAction } from "../interfaces/gesture.js";
import type { GestureProcessor } from "./gestureProcessor.js";
import type { SpotifyService } from "./spotifyService.js";
import type { WeatherService } from "./weatherService.js";

const VALID_ACTIONS = new Set<string>([
  "next",
  "previous",
  "play",
  "pause",
  "play_pause",
  "volume_up",
  "volume_down",
  "liked",
  "alert",
  "playlist:focus",
  "playlist:party",
  "playlist:sleep",
]);

export class WsService {
  private wss: WebSocketServer | null = null;

  constructor(
    private readonly processor: GestureProcessor,
    private readonly spotify: SpotifyService,
    private readonly weather: WeatherService,
  ) {}

  attach(server: Server): void {
    if (this.wss) return;
    this.wss = new WebSocketServer({ server, path: "/ws" });

    this.processor.setHooks({
      onGestureEvent: (event) =>
        this.broadcast({ type: "gesture_event", data: event }),
      onStatsUpdate: (stats) =>
        this.broadcast({ type: "stats_update", data: stats }),
      onEsp32Update: (esp32) =>
        this.broadcast({ type: "esp32_status", data: esp32 }),
      onHealthUpdate: (health) =>
        this.broadcast({ type: "health_update", data: health }),
      onBufferUpdate: (gestureBuffer, recentCommands) =>
        this.broadcast({
          type: "buffer_update",
          data: { gestureBuffer, recentCommands },
        }),
      onConfigUpdate: (config) =>
        this.broadcast({ type: "config_update", data: config }),
    });

    this.spotify.onStateChange((state) => {
      this.broadcast({ type: "spotify_state", data: state });
    });

    this.weather.onUpdate((weatherState) => {
      this.broadcast({ type: "weather_update", data: weatherState });
    });

    this.wss.on("connection", (ws) => {
      this.sendToClient(ws, {
        type: "init",
        data: this.processor.getSnapshot(),
      });

      ws.on("message", (raw) => {
        void this.handleClientMessage(ws, raw.toString("utf8"));
      });
    });
  }

  broadcast(message: WsServerMessage): void {
    if (!this.wss) return;
    const encoded = JSON.stringify(message);
    for (const client of this.wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(encoded);
      }
    }
  }

  async close(): Promise<void> {
    if (!this.wss) return;
    const wss = this.wss;
    this.wss = null;
    await new Promise<void>((resolve) => {
      wss.close(() => resolve());
    });
  }

  private sendToClient(ws: WebSocket, message: WsServerMessage): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(message));
    }
  }

  private async handleClientMessage(ws: WebSocket, raw: string): Promise<void> {
    let msg: WsClientMessage;
    try {
      msg = JSON.parse(raw) as WsClientMessage;
    } catch {
      this.sendToClient(ws, {
        type: "error",
        data: { message: "Invalid JSON message" },
      });
      return;
    }

    try {
      switch (msg.type) {
        case "simulate_gesture":
          await this.processor.triggerGestureViaBusOrDirect(
            msg.gesture,
            msg.confidence,
            Boolean(msg.bypassDebounce),
          );
          break;
        case "spotify_action":
          if (!VALID_ACTIONS.has(msg.action)) {
            throw new Error(`Unsupported action: ${msg.action}`);
          }
          await this.processor.executeManualAction(msg.action as SpotifyAction);
          break;
        case "weather_override":
          this.weather.setOverride(msg.condition, msg.tempF);
          break;
        case "weather_refresh":
          await this.weather.refresh();
          break;
        case "clear_buffer":
          this.processor.clearBuffer();
          break;
        case "toggle_arm":
          this.processor.toggleArmedMode();
          break;
        case "set_threshold":
          this.processor.setConfidenceThreshold(msg.confidenceThreshold);
          break;
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.sendToClient(ws, { type: "error", data: { message } });
    }
  }
}
