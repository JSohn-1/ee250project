import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type LlmProviderMode =
  | "auto"
  | "gemini"
  | "groq"
  | "openrouter"
  | "ollama"
  | "mock";

const RESERVED_MQTT_CLIENT_IDS = new Set([
  "rishir-gesture-pub",
  "rishir-gesture-sub",
  "rishir-esp32",
]);

export interface AppConfig {
  port: number;
  host: string;
  mqttUrl: string;
  mqttTopicPrefix: string;
  mqttCommandTopic: string;
  mqttEsp32StatusTopic: string;
  mqttEsp32AckTopic: string;
  mqttClientId: string;
  mqttUsername?: string;
  mqttPassword?: string;
  mqttCaPath?: string;
  mqttCertPath?: string;
  mqttKeyPath?: string;
  mqttRejectUnauthorized: boolean;
  confidenceThreshold: number;
  gestureBufferSize: number;
  debounceMs: number;
  toggleCooldownMs: number;
  spotifyClientId: string;
  spotifyRedirectUri: string;
  spotifyTokenPath: string;
  spotifyPlaylists: {
    focus: string;
    party: string;
    sleep: string;
  };
  llmProvider: LlmProviderMode;
  geminiApiKey: string;
  geminiModel: string;
  groqApiKey: string;
  groqModel: string;
  openrouterApiKey: string;
  openrouterModel: string;
  ollamaUrl: string;
  ollamaModel: string;
  openWeatherApiKey: string;
  weatherCity: string;
  weatherUnits: "imperial" | "metric";
  influxUrl: string;
  influxToken: string;
  influxOrg: string;
  influxBucket: string;
  frontendDir: string;
}

function loadDotEnvFiles(): void {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(currentDir, "../../.env"),
    path.resolve(currentDir, "../../../.env"),
    path.resolve(process.cwd(), ".env"),
  ];

  for (const envPath of candidates) {
    if (!fs.existsSync(envPath)) continue;
    const raw = fs.readFileSync(envPath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eqIdx = trimmed.indexOf("=");
      if (eqIdx <= 0) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      let val = trimmed.slice(eqIdx + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (process.env[key] === undefined) {
        process.env[key] = val;
      }
    }
  }
}

function parseNumber(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function optionalString(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function resolveClientId(rawClientId: string | undefined): string {
  const candidate = rawClientId?.trim();
  if (candidate && !RESERVED_MQTT_CLIENT_IDS.has(candidate)) {
    return candidate;
  }
  if (candidate && RESERVED_MQTT_CLIENT_IDS.has(candidate)) {
    console.warn(
      `[MQTT] Ignoring reserved client ID '${candidate}'; generating a unique rishir-spotify-sub ID instead`,
    );
  }
  return `rishir-spotify-sub-${crypto.randomBytes(4).toString("hex")}`;
}

export function loadConfig(): AppConfig {
  loadDotEnvFiles();

  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const backendRoot = path.resolve(currentDir, "..");
  const frontendDir = path.resolve(backendRoot, "../frontend");

  const rawProvider = (process.env.LLM_PROVIDER || "auto").toLowerCase();
  const llmProvider: LlmProviderMode =
    rawProvider === "gemini" ||
    rawProvider === "groq" ||
    rawProvider === "openrouter" ||
    rawProvider === "ollama" ||
    rawProvider === "mock"
      ? rawProvider
      : "auto";

  const weatherUnits =
    process.env.WEATHER_UNITS === "metric" ? "metric" : "imperial";

  const rawPrefix = (process.env.MQTT_TOPIC_PREFIX || "rishir")
    .trim()
    .replace(/^\/+|\/+$/g, "");

  const cleanPrefix = rawPrefix || "rishir";

  const config: AppConfig = {
    port: parseNumber(process.env.PORT, 8080),
    host: process.env.HOST || "0.0.0.0",
    mqttUrl:
      process.env.MQTT_URL ||
      process.env.MQTT ||
      "mqtt://broker.hivemq.com:1883",
    mqttTopicPrefix: cleanPrefix,
    mqttCommandTopic:
      process.env.MQTT_COMMAND_TOPIC?.trim() || `${cleanPrefix}/gesture/command`,
    mqttEsp32StatusTopic:
      process.env.MQTT_ESP32_STATUS_TOPIC?.trim() || `${cleanPrefix}/gesture/status`,
    mqttEsp32AckTopic:
      process.env.MQTT_ESP32_ACK_TOPIC?.trim() || `${cleanPrefix}/gesture/ack`,
    mqttClientId: resolveClientId(process.env.MQTT_CLIENT_ID),
    mqttRejectUnauthorized: process.env.MQTT_REJECT_UNAUTHORIZED !== "false",
    confidenceThreshold: parseNumber(process.env.CONFIDENCE_THRESHOLD, 0.7),
    gestureBufferSize: Math.max(
      1,
      Math.floor(parseNumber(process.env.GESTURE_BUFFER_SIZE, 5)),
    ),
    debounceMs: Math.max(0, parseNumber(process.env.DEBOUNCE_MS, 1500)),
    toggleCooldownMs: Math.max(
      0,
      parseNumber(process.env.TOGGLE_COOLDOWN_MS, 4000),
    ),
    spotifyClientId: process.env.SPOTIFY_CLIENT_ID || "",
    spotifyRedirectUri:
      process.env.SPOTIFY_REDIRECT_URI ||
      "http://127.0.0.1:8080/api/auth/spotify/callback",
    spotifyTokenPath: path.resolve(
      backendRoot,
      process.env.SPOTIFY_TOKEN_PATH || "./data/spotify-tokens.json",
    ),
    spotifyPlaylists: {
      focus: process.env.SPOTIFY_PLAYLIST_FOCUS || "",
      party: process.env.SPOTIFY_PLAYLIST_PARTY || "",
      sleep: process.env.SPOTIFY_PLAYLIST_SLEEP || "",
    },
    llmProvider,
    geminiApiKey: process.env.GEMINI_API_KEY || "",
    geminiModel: process.env.GEMINI_MODEL || "gemini-2.5-flash",
    groqApiKey: process.env.GROQ_API_KEY || "",
    groqModel: process.env.GROQ_MODEL || "llama-3.3-70b-versatile",
    openrouterApiKey: process.env.OPENROUTER_API_KEY || "",
    openrouterModel:
      process.env.OPENROUTER_MODEL ||
      "meta-llama/llama-3.3-70b-instruct:free",
    ollamaUrl: process.env.OLLAMA_URL || "http://localhost:11434",
    ollamaModel: process.env.OLLAMA_MODEL || "llama3.2",
    openWeatherApiKey: process.env.OPENWEATHER_API_KEY || "",
    weatherCity: process.env.WEATHER_CITY || "Los Angeles,US",
    weatherUnits,
    influxUrl: process.env.INFLUXDB_URL || "http://localhost:8086",
    influxToken: process.env.INFLUXDB_TOKEN || "",
    influxOrg: process.env.INFLUXDB_ORG || "gesturesync",
    influxBucket: process.env.INFLUXDB_BUCKET || "gesture_events",
    frontendDir,
  };

  const mqttUsername = optionalString(process.env.MQTT_USERNAME);
  if (mqttUsername) config.mqttUsername = mqttUsername;
  const mqttPassword = optionalString(process.env.MQTT_PASSWORD);
  if (mqttPassword) config.mqttPassword = mqttPassword;
  const mqttCaPath = optionalString(process.env.MQTT_CA_PATH);
  if (mqttCaPath) config.mqttCaPath = path.resolve(backendRoot, mqttCaPath);
  const mqttCertPath = optionalString(process.env.MQTT_CERT_PATH);
  if (mqttCertPath)
    config.mqttCertPath = path.resolve(backendRoot, mqttCertPath);
  const mqttKeyPath = optionalString(process.env.MQTT_KEY_PATH);
  if (mqttKeyPath) config.mqttKeyPath = path.resolve(backendRoot, mqttKeyPath);

  return config;
}
