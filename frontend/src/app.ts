import type {
  Esp32CommandCode,
  Esp32State,
  GestureEvent,
  LLMInferenceTrace,
  ServiceHealth,
  SpotifyPlaybackState,
  SystemSnapshot,
  SystemStats,
  WeatherState,
  WsServerMessage,
} from "./types.js";

const LED_BEHAVIOR_DESCRIPTIONS: Record<Esp32CommandCode | "IDLE", { desc: string; buzzer: string }> = {
  IDLE: { desc: "Waiting for MQTT command on rishir/gesture/command", buzzer: "Silent" },
  NEXT: { desc: "Double-flash blue", buzzer: "Short chirp x2" },
  PREVIOUS: { desc: "Double-flash blue", buzzer: "Short chirp x2" },
  PAUSE: { desc: "Long flash red", buzzer: "Soft low tone" },
  PLAY: { desc: "Double-flash green", buzzer: "Soft rising tone" },
  LIKED: { desc: "Slow pulse purple", buzzer: "Warm chime" },
  VOLUME_UP: { desc: "Orange brightness scaled to volume", buzzer: "Soft tick" },
  VOLUME_DOWN: { desc: "Orange brightness scaled to volume", buzzer: "Soft tick" },
  ALERT: { desc: "Rapid red flash (alert pattern)", buzzer: "ALARM active (3s)" },
  ARM: { desc: "Rapid red flash (arm mode)", buzzer: "ALARM active (3s)" },
  LLM_INFERRED: { desc: "Slow pulse light blue — AI inferred intent", buzzer: "Dual AI chime" },
};

const WEIRD_GESTURES = ["point_up", "hold_palm", "wave_circle", "pinch_twist", "tilt_wrist"];
let weirdIndex = 0;

class GestureSyncDashboard {
  private ws: WebSocket | null = null;
  private snapshot: SystemSnapshot | null = null;
  private reconnectTimer: number | null = null;
  private backendOrigin = "http://127.0.0.1:8080";

  private el(id: string): HTMLElement {
    const node = document.getElementById(id);
    if (!node) throw new Error(`Missing DOM element #${id}`);
    return node;
  }

  async init(): Promise<void> {
    this.backendOrigin = await this.resolveBackendOrigin();
    this.updateBackendLinks();
    this.bindControls();
    this.checkUrlNotices();
    this.connectWebSocket();
  }

  private async resolveBackendOrigin(): Promise<string> {
    const params = new URLSearchParams(window.location.search);
    const explicit = params.get("backend");
    if (explicit) {
      return explicit.replace(/\/$/, "");
    }

    if (window.location.protocol.startsWith("http")) {
      try {
        const res = await fetch(`${window.location.origin}/api/health`);
        const contentType = res.headers.get("content-type") ?? "";
        if (res.ok && contentType.includes("application/json")) {
          const data = (await res.json()) as { ok?: boolean };
          if (data.ok) {
            return window.location.origin;
          }
        }
      } catch {
        // Not served by the Express backend; fall back to default backend origin.
      }
    }

    return "http://127.0.0.1:8080";
  }

  private updateBackendLinks(): void {
    const loginLink = this.el("btn-spotify-login") as HTMLAnchorElement;
    loginLink.href = `${this.backendOrigin}/api/auth/spotify/login`;
  }

  private checkUrlNotices(): void {
    const params = new URLSearchParams(window.location.search);
    if (params.get("spotify_connected") === "1") {
      this.showToast("Spotify connected via OAuth 2.0 PKCE!");
      window.history.replaceState({}, "", "/");
    } else if (params.has("spotify_error")) {
      this.showToast(`Spotify auth error: ${params.get("spotify_error")}`);
      window.history.replaceState({}, "", "/");
    }
  }

  private showToast(message: string): void {
    const toast = this.el("toast-banner");
    toast.textContent = message;
    toast.classList.remove("hidden");
    window.setTimeout(() => toast.classList.add("hidden"), 5000);
  }

  private connectWebSocket(): void {
    const backendUrl = new URL(this.backendOrigin);
    const proto = backendUrl.protocol === "https:" ? "wss:" : "ws:";
    const wsUrl = `${proto}//${backendUrl.host}/ws`;
    this.setPill("pill-ws", "WS: Connecting", false);

    const ws = new WebSocket(wsUrl);
    this.ws = ws;

    ws.addEventListener("open", () => {
      this.setPill("pill-ws", "WS: Live", true);
    });

    ws.addEventListener("message", (event) => {
      try {
        const msg = JSON.parse(String(event.data)) as WsServerMessage;
        this.handleWsMessage(msg);
      } catch {
        // Ignore malformed server payload
      }
    });

    ws.addEventListener("close", () => {
      this.setPill("pill-ws", "WS: Reconnecting", false);
      if (this.reconnectTimer === null) {
        this.reconnectTimer = window.setTimeout(() => {
          this.reconnectTimer = null;
          this.connectWebSocket();
        }, 2000);
      }
    });
  }

  private sendWs(payload: Record<string, unknown>): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
    }
  }

  private handleWsMessage(msg: WsServerMessage): void {
    switch (msg.type) {
      case "init":
        this.snapshot = msg.data;
        this.renderAll();
        break;
      case "gesture_event":
        if (!this.snapshot) return;
        this.upsertEvent(msg.data);
        if (msg.data.llmTrace) {
          this.snapshot.lastLlmTrace = msg.data.llmTrace;
          this.renderLlmTrace(msg.data.llmTrace);
        }
        this.renderEvents();
        break;
      case "spotify_state":
        if (!this.snapshot) return;
        this.snapshot.spotify = msg.data;
        this.renderSpotify(msg.data);
        this.renderEsp32(this.snapshot.esp32, msg.data);
        break;
      case "weather_update":
        if (!this.snapshot) return;
        this.snapshot.weather = msg.data;
        this.renderWeather(msg.data);
        break;
      case "esp32_status":
        if (!this.snapshot) return;
        this.snapshot.esp32 = msg.data;
        this.renderEsp32(msg.data, this.snapshot.spotify);
        this.renderHealth(this.snapshot.health, msg.data);
        break;
      case "health_update":
        if (!this.snapshot) return;
        this.snapshot.health = msg.data;
        this.renderHealth(msg.data, this.snapshot.esp32);
        break;
      case "buffer_update":
        if (!this.snapshot) return;
        this.snapshot.gestureBuffer = msg.data.gestureBuffer;
        this.snapshot.recentCommands = msg.data.recentCommands;
        this.renderBuffers(msg.data.gestureBuffer, msg.data.recentCommands);
        break;
      case "stats_update":
        if (!this.snapshot) return;
        this.snapshot.stats = msg.data;
        this.renderStats(msg.data);
        break;
      case "config_update":
        if (!this.snapshot) return;
        this.snapshot.config = msg.data;
        this.renderThreshold(msg.data.confidenceThreshold);
        break;
      case "error":
        this.showToast(msg.data.message);
        break;
    }
  }

  private upsertEvent(ev: GestureEvent): void {
    if (!this.snapshot) return;
    const idx = this.snapshot.events.findIndex((item) => item.id === ev.id);
    if (idx >= 0) {
      this.snapshot.events[idx] = ev;
    } else {
      this.snapshot.events.unshift(ev);
      if (this.snapshot.events.length > 200) {
        this.snapshot.events.length = 200;
      }
    }
  }

  private bindControls(): void {
    document.querySelectorAll<HTMLButtonElement>("[data-action]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const action = btn.dataset.action;
        if (action) this.sendWs({ type: "spotify_action", action });
      });
    });

    document.querySelectorAll<HTMLButtonElement>("[data-gesture]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const gesture = btn.dataset.gesture;
        const conf = Number(btn.dataset.conf ?? "0.95");
        if (gesture) {
          this.sendWs({
            type: "simulate_gesture",
            gesture,
            confidence: conf,
            bypassDebounce: true,
          });
        }
      });
    });

    this.el("btn-ambiguous-demo").addEventListener("click", () => {
      const gesture = WEIRD_GESTURES[weirdIndex % WEIRD_GESTURES.length] ?? "point_up";
      weirdIndex += 1;
      this.sendWs({
        type: "simulate_gesture",
        gesture,
        confidence: 0.42,
        bypassDebounce: true,
      });
    });

    const form = this.el("custom-gesture-form") as HTMLFormElement;
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const nameInput = this.el("custom-gesture-name") as HTMLInputElement;
      const confInput = this.el("custom-gesture-conf") as HTMLInputElement;
      const gesture = nameInput.value.trim();
      const confidence = Number(confInput.value);
      if (!gesture) return;
      this.sendWs({
        type: "simulate_gesture",
        gesture,
        confidence: Number.isFinite(confidence) ? confidence : 0.4,
        bypassDebounce: true,
      });
    });

    const slider = this.el("threshold-slider") as HTMLInputElement;
    slider.addEventListener("input", () => {
      this.el("threshold-value").textContent = Number(slider.value).toFixed(2);
    });
    slider.addEventListener("change", () => {
      this.sendWs({
        type: "set_threshold",
        confidenceThreshold: Number(slider.value),
      });
    });

    this.el("btn-weather-rain").addEventListener("click", () => {
      this.sendWs({ type: "weather_override", condition: "Rain", tempF: 58 });
    });
    this.el("btn-weather-sun").addEventListener("click", () => {
      this.sendWs({ type: "weather_override", condition: "Clear", tempF: 78 });
    });
    this.el("btn-weather-refresh").addEventListener("click", () => {
      this.sendWs({ type: "weather_refresh" });
    });
    this.el("btn-clear-buffer").addEventListener("click", () => {
      this.sendWs({ type: "clear_buffer" });
    });

    this.el("btn-spotify-logout").addEventListener("click", async () => {
      await fetch(`${this.backendOrigin}/api/auth/spotify/logout`, { method: "POST" });
      this.showToast("Disconnected Spotify account.");
    });
  }

  private renderAll(): void {
    if (!this.snapshot) return;
    this.renderHealth(this.snapshot.health, this.snapshot.esp32);
    this.renderSpotify(this.snapshot.spotify);
    this.renderWeather(this.snapshot.weather);
    this.renderEsp32(this.snapshot.esp32, this.snapshot.spotify);
    this.renderThreshold(this.snapshot.config.confidenceThreshold);
    this.renderBuffers(this.snapshot.gestureBuffer, this.snapshot.recentCommands);
    this.renderLlmTrace(this.snapshot.lastLlmTrace);
    this.renderStats(this.snapshot.stats);
    this.renderEvents();
  }

  private setPill(id: string, text: string, on: boolean): void {
    const el = this.el(id);
    el.textContent = text;
    el.dataset.status = on ? "on" : "off";
  }

  private renderHealth(health: ServiceHealth, esp32: Esp32State): void {
    this.setPill("pill-mqtt", health.mqttConnected ? "MQTT: Connected" : "MQTT: Offline", health.mqttConnected);
    this.setPill("pill-pipeline", health.pipelineOnline ? "Pipeline: Online" : "Pipeline: Offline", health.pipelineOnline);
    this.setPill("pill-esp32", esp32.online ? "ESP32: Online" : "ESP32: Offline", esp32.online);
    this.el("pill-llm").textContent = `LLM: ${health.llmProvider}`;

    const armedBadge = this.el("esp32-armed-badge");
    armedBadge.textContent = health.armedMode ? "ARMED / ALERT" : "Disarmed";
    armedBadge.classList.toggle("armed", health.armedMode);

    const loginBtn = this.el("btn-spotify-login");
    const logoutBtn = this.el("btn-spotify-logout");
    loginBtn.classList.toggle("hidden", health.spotifyConnected);
    logoutBtn.classList.toggle("hidden", !health.spotifyConnected);
  }

  private renderSpotify(spotify: SpotifyPlaybackState): void {
    const badge = this.el("spotify-mode-badge");
    badge.textContent = spotify.connected
      ? `Connected${spotify.userDisplayName ? `: ${spotify.userDisplayName}` : ""}`
      : "Simulation Mode";
    badge.classList.toggle("active", spotify.connected);

    const art = this.el("album-art");
    if (spotify.albumArtUrl) {
      art.innerHTML = `<img src="${this.escapeHtml(spotify.albumArtUrl)}" alt="Album art" />`;
    } else {
      art.innerHTML = `<span class="vinyl-icon">♫</span>`;
    }

    this.el("track-name").textContent = spotify.trackName || "No active track";
    this.el("track-artist").textContent = spotify.artistName || spotify.deviceName || "—";
    this.el("track-context").textContent = spotify.contextLabel;
    this.el("track-state").textContent = spotify.isPlaying ? "▶ Playing" : "⏸ Paused";
    this.el("track-liked").classList.toggle("hidden", !spotify.likedCurrentTrack);

    this.el("volume-fill").style.width = `${spotify.volumePercent}%`;
    this.el("volume-label").textContent = `${spotify.volumePercent}%`;
  }

  private renderWeather(weather: WeatherState): void {
    this.el("weather-summary").textContent =
      `${weather.city} • ${weather.condition} • ${weather.tempF}°F (${weather.source})`;
  }

  private renderEsp32(esp32: Esp32State, spotify?: SpotifyPlaybackState): void {
    const music = spotify ?? this.snapshot?.spotify;
    const syncedPlaybackPattern: Esp32CommandCode | "IDLE" = music
      ? music.isPlaying
        ? "PLAY"
        : "PAUSE"
      : "IDLE";
    const pattern = (esp32.lastCommand ?? syncedPlaybackPattern) as Esp32CommandCode | "IDLE";
    const orb = this.el("esp32-led-orb");
    orb.dataset.pattern = "";
    orb.dataset.color = "";
    void orb.offsetWidth; // trigger CSS animation restart
    orb.dataset.pattern = pattern;
    if (esp32.ledColor) {
      orb.dataset.color = esp32.ledColor;
    }

    const activeVolume = esp32.volume ?? music?.volumePercent ?? null;
    const musicSummary = music
      ? `${music.isPlaying ? "▶ Playing" : "⏸ Paused"} • Vol ${activeVolume ?? music.volumePercent}%${music.likedCurrentTrack ? " • ♥ Liked" : ""}`
      : "Waiting for music state...";

    const info = LED_BEHAVIOR_DESCRIPTIONS[pattern] ?? LED_BEHAVIOR_DESCRIPTIONS.IDLE;
    this.el("esp32-pattern-label").textContent = esp32.ledColor
      ? `${pattern} (${esp32.ledColor})`
      : pattern;
    this.el("esp32-behavior-desc").textContent = `${info.desc}${music ? ` • ${music.trackName}` : ""}`;
    this.el("esp32-buzzer").textContent = `Buzzer: ${info.buzzer}`;
    this.el("esp32-music-sync").textContent = musicSummary;
    this.el("esp32-last-cmd").textContent = esp32.lastCommand
      ? `${esp32.lastCommand}${esp32.ledColor ? ` • ${esp32.ledColor}` : ""}`
      : syncedPlaybackPattern;
    const ackOrDeviceParts: string[] = [esp32.deviceId];
    if (esp32.lastAckCommand) {
      ackOrDeviceParts.push(`ack ${esp32.lastAckCommand} (${esp32.lastAckLatencyMs ?? 0}ms)`);
    }
    this.el("esp32-last-ack").textContent = ackOrDeviceParts.join(" • ");

    const telemetryParts: string[] = [];
    if (esp32.volume !== null) telemetryParts.push(`ESP Vol ${esp32.volume}%`);
    if (esp32.rssi !== null) telemetryParts.push(`${esp32.rssi} dBm`);
    if (esp32.uptimeSec !== null) telemetryParts.push(`${esp32.uptimeSec}s`);
    if (esp32.tempC !== null) telemetryParts.push(`${esp32.tempC.toFixed(1)}°C`);
    this.el("esp32-rssi").textContent =
      telemetryParts.length > 0 ? telemetryParts.join(" • ") : esp32.online ? "Heartbeat active" : "No heartbeat yet";
  }

  private renderThreshold(val: number): void {
    const slider = this.el("threshold-slider") as HTMLInputElement;
    slider.value = val.toFixed(2);
    this.el("threshold-value").textContent = val.toFixed(2);
  }

  private renderBuffers(gestureBuffer: string[], recentCommands: string[]): void {
    const bufEl = this.el("gesture-buffer-chips");
    bufEl.innerHTML =
      gestureBuffer.length > 0
        ? gestureBuffer.map((g) => `<span class="chip mono">${this.escapeHtml(g)}</span>`).join("")
        : `<span class="muted small">Empty — send a gesture below threshold</span>`;

    const cmdEl = this.el("recent-commands-chips");
    cmdEl.innerHTML =
      recentCommands.length > 0
        ? recentCommands.map((c) => `<span class="chip mono">${this.escapeHtml(c)}</span>`).join("")
        : `<span class="muted small">None yet</span>`;
  }

  private renderLlmTrace(trace: LLMInferenceTrace | null): void {
    const box = this.el("llm-trace-box");
    if (!trace) {
      box.innerHTML = `<div class="llm-trace-empty muted">No LLM fallback triggered yet. Try clicking <strong>✨ Weird Gesture</strong> or setting confidence below threshold.</div>`;
      return;
    }

    box.innerHTML = `
      <div class="card-header">
        <strong>Inferred: <code>${this.escapeHtml(trace.parsedAction)}</code></strong>
        <span class="mono muted">${this.escapeHtml(trace.provider)} (${this.escapeHtml(trace.model)}) • ${trace.latencyMs} ms</span>
      </div>
      <div class="label">Prompt Context Sent</div>
      <pre>${this.escapeHtml(trace.userPrompt)}</pre>
      <div class="label">Raw LLM Output</div>
      <pre>${this.escapeHtml(trace.rawResponse)}</pre>
    `;
  }

  private renderStats(stats: SystemStats): void {
    this.el("stat-total").textContent = String(stats.totalEvents);
    this.el("stat-model").textContent = String(stats.modelCount);
    this.el("stat-llm").textContent = String(stats.llmCount);
    this.el("stat-conf").textContent = stats.averageConfidence.toFixed(2);
  }

  private renderEvents(): void {
    const tbody = this.el("events-tbody");
    const events = this.snapshot?.events ?? [];
    if (events.length === 0) {
      tbody.innerHTML = `<tr><td colspan="8" class="muted center">Waiting for gesture events...</td></tr>`;
      return;
    }

    tbody.innerHTML = events
      .slice(0, 40)
      .map((ev) => {
        const timeStr = new Date(ev.timestamp).toLocaleTimeString();
        const ackStr = ev.ackReceived
          ? `ack ${ev.ackLatencyMs ?? 0}ms`
          : `${ev.latencyMs}ms`;
        return `
          <tr>
            <td class="mono">${this.escapeHtml(timeStr)}</td>
            <td class="mono">${this.escapeHtml(ev.gesture)}</td>
            <td class="mono">${(ev.confidence * 100).toFixed(0)}%</td>
            <td><span class="src-badge src-${ev.source}">${ev.source}</span></td>
            <td class="mono">${this.escapeHtml(ev.action)}</td>
            <td class="mono">${this.escapeHtml(ev.esp32Command)}</td>
            <td>${this.escapeHtml(ev.weatherCondition)}</td>
            <td class="mono">${this.escapeHtml(ackStr)}</td>
          </tr>
        `;
      })
      .join("");
  }

  private escapeHtml(str: string): string {
    return str
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }
}

window.addEventListener("DOMContentLoaded", () => {
  void new GestureSyncDashboard().init();
});
