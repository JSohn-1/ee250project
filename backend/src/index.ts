import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { loadConfig, type AppConfig } from "./config.js";
import { createApiRouter } from "./routes/api.js";
import { GestureProcessor } from "./services/gestureProcessor.js";
import { InfluxService } from "./services/influxService.js";
import { LlmService } from "./services/llmService.js";
import { MqttService } from "./services/mqttService.js";
import { SpotifyService } from "./services/spotifyService.js";
import { WeatherService } from "./services/weatherService.js";
import { WsService } from "./services/wsService.js";

export interface AppRuntime {
  app: express.Express;
  server: http.Server;
  config: AppConfig;
  mqtt: MqttService;
  spotify: SpotifyService;
  weather: WeatherService;
  influx: InfluxService;
  llm: LlmService;
  processor: GestureProcessor;
  ws: WsService;
  start: () => Promise<void>;
  stop: () => Promise<void>;
}

export function createAppRuntime(overrides?: Partial<AppConfig>): AppRuntime {
  const config: AppConfig = { ...loadConfig(), ...overrides };

  const mqtt = new MqttService(config);
  const spotify = new SpotifyService(config);
  const weather = new WeatherService(config);
  const influx = new InfluxService(config);
  const llm = new LlmService(config);
  const processor = new GestureProcessor(
    config,
    mqtt,
    spotify,
    llm,
    weather,
    influx,
  );
  const ws = new WsService(processor, spotify, weather);

  const app = express();
  app.use(express.json());
  app.use("/api", (req, res, next) => {
    const origin = req.headers.origin;
    if (
      origin &&
      /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)
    ) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    }
    if (req.method === "OPTIONS") {
      res.sendStatus(204);
      return;
    }
    next();
  });
  app.use("/api", createApiRouter({ processor, spotify, weather, influx }));
  app.use(express.static(config.frontendDir));

  app.get("/", (_req, res) => {
    res.sendFile(path.join(config.frontendDir, "index.html"));
  });

  const server = http.createServer(app);
  ws.attach(server);
  processor.registerMqttHandlers();

  let spotifyPollTimer: NodeJS.Timeout | null = null;

  const start = async (): Promise<void> => {
    await Promise.all([
      weather.start(),
      influx.checkHealth(),
      mqtt.connect(),
      spotify.syncCurrentlyPlaying(),
    ]);

    processor.startWatchdog();

    spotifyPollTimer = setInterval(() => {
      if (spotify.isConnected()) {
        void spotify.syncCurrentlyPlaying();
      }
    }, 10_000);

    await new Promise<void>((resolve) => {
      server.listen(config.port, config.host, () => {
        console.log(
          `[GestureSync] Server listening on http://${config.host}:${config.port}`,
        );
        console.log(
          `[GestureSync] WebSocket endpoint ws://127.0.0.1:${config.port}/ws`,
        );
        console.log(
          `[GestureSync] Active LLM provider: ${llm.resolveActiveProvider()}`,
        );
        resolve();
      });
    });
  };

  const stop = async (): Promise<void> => {
    processor.stopWatchdog();
    weather.stop();
    if (spotifyPollTimer) {
      clearInterval(spotifyPollTimer);
      spotifyPollTimer = null;
    }
    await Promise.all([
      ws.close(),
      mqtt.close(),
      new Promise<void>((resolve) => server.close(() => resolve())),
    ]);
  };

  return {
    app,
    server,
    config,
    mqtt,
    spotify,
    weather,
    influx,
    llm,
    processor,
    ws,
    start,
    stop,
  };
}

const isMainModule =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  const runtime = createAppRuntime();
  void runtime.start().catch((err) => {
    console.error("[GestureSync] Fatal startup error:", err);
    process.exit(1);
  });

  const shutdown = () => {
    console.log("\n[GestureSync] Shutting down...");
    void runtime.stop().finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
