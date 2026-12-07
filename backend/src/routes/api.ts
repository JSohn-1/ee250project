import express, { type Router } from "express";
import type { SpotifyAction } from "../interfaces/gesture.js";
import type { GestureProcessor } from "../services/gestureProcessor.js";
import type { InfluxService } from "../services/influxService.js";
import type { SpotifyService } from "../services/spotifyService.js";
import type { WeatherService } from "../services/weatherService.js";

const ALLOWED_MANUAL_ACTIONS = new Set<string>([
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

export function createApiRouter(deps: {
  processor: GestureProcessor;
  spotify: SpotifyService;
  weather: WeatherService;
  influx: InfluxService;
}): Router {
  const router = express.Router();

  router.get("/health", async (_req, res) => {
    await deps.influx.checkHealth();
    res.json({
      ok: true,
      ...deps.processor.getHealth(),
      timestamp: Date.now(),
    });
  });

  router.get("/state", (_req, res) => {
    res.json(deps.processor.getSnapshot());
  });

  router.get("/events", (_req, res) => {
    const snap = deps.processor.getSnapshot();
    res.json({
      events: snap.events,
      stats: snap.stats,
      gestureBuffer: snap.gestureBuffer,
      lastLlmTrace: snap.lastLlmTrace,
    });
  });

  router.get("/auth/spotify/login", (_req, res) => {
    try {
      const loginUrl = deps.spotify.createLoginUrl();
      res.redirect(loginUrl);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      res.status(400).json({ error: message });
    }
  });

  router.get("/auth/spotify/callback", async (req, res) => {
    const code = typeof req.query.code === "string" ? req.query.code : "";
    const state = typeof req.query.state === "string" ? req.query.state : "";
    const error = typeof req.query.error === "string" ? req.query.error : "";

    if (error) {
      res.redirect(`/?spotify_error=${encodeURIComponent(error)}`);
      return;
    }
    if (!code || !state) {
      res.status(400).send("Missing code or state parameter");
      return;
    }

    try {
      await deps.spotify.handleCallback(code, state);
      res.redirect("/?spotify_connected=1");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      res.redirect(`/?spotify_error=${encodeURIComponent(message)}`);
    }
  });

  router.post("/auth/spotify/logout", (_req, res) => {
    const playback = deps.spotify.logout();
    res.json({ ok: true, spotify: playback });
  });

  router.post("/spotify/action", async (req, res) => {
    const action =
      typeof req.body?.action === "string" ? req.body.action.trim() : "";
    if (!ALLOWED_MANUAL_ACTIONS.has(action)) {
      res.status(400).json({ error: `Invalid Spotify action: '${action}'` });
      return;
    }
    const event = await deps.processor.executeManualAction(
      action as SpotifyAction,
    );
    res.json({ ok: true, event, spotify: deps.spotify.getPlaybackState() });
  });

  router.post("/simulate/gesture", async (req, res) => {
    const gesture =
      typeof req.body?.gesture === "string" ? req.body.gesture.trim() : "";
    const rawConfidence = Number(req.body?.confidence ?? 0.95);
    const bypassDebounce = Boolean(req.body?.bypassDebounce ?? true);

    if (!gesture) {
      res.status(400).json({ error: "Missing 'gesture' field" });
      return;
    }

    const confidence = Number.isFinite(rawConfidence)
      ? Math.min(1, Math.max(0, rawConfidence))
      : 0.95;

    const result = await deps.processor.triggerGestureViaBusOrDirect(
      gesture,
      confidence,
      bypassDebounce,
    );
    res.json({ ok: true, ...result });
  });

  router.post("/weather/refresh", async (_req, res) => {
    const weather = await deps.weather.refresh();
    res.json({ ok: true, weather });
  });

  router.post("/weather/override", (req, res) => {
    const condition =
      typeof req.body?.condition === "string" ? req.body.condition : "Rain";
    const tempF = Number(req.body?.tempF ?? 58);
    const weather = deps.weather.setOverride(condition, tempF);
    res.json({ ok: true, weather });
  });

  router.post("/config/threshold", (req, res) => {
    const value = Number(req.body?.confidenceThreshold);
    if (!Number.isFinite(value)) {
      res.status(400).json({ error: "Invalid confidenceThreshold" });
      return;
    }
    const updated = deps.processor.setConfidenceThreshold(value);
    res.json({ ok: true, confidenceThreshold: updated });
  });

  router.post("/buffer/clear", (_req, res) => {
    deps.processor.clearBuffer();
    res.json({ ok: true });
  });

  return router;
}
