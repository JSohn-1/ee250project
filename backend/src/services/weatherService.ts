import type { AppConfig } from "../config.js";
import type { WeatherState } from "../interfaces/events.js";

const THIRTY_MINUTES_MS = 30 * 60 * 1000;

interface OpenWeatherResponse {
  name?: string;
  weather?: Array<{ main?: string; description?: string; icon?: string }>;
  main?: { temp?: number };
}

export class WeatherService {
  private state: WeatherState;
  private timer: NodeJS.Timeout | null = null;
  private readonly updateCallbacks: Array<(weather: WeatherState) => void> = [];

  constructor(private readonly config: AppConfig) {
    this.state = {
      city: config.weatherCity,
      condition: "Clear",
      description: "clear sky",
      tempF: 72,
      icon: "01d",
      source: "fallback",
      updatedAt: Date.now(),
    };
  }

  getState(): WeatherState {
    return { ...this.state };
  }

  isConfigured(): boolean {
    return Boolean(this.config.openWeatherApiKey);
  }

  onUpdate(cb: (weather: WeatherState) => void): void {
    this.updateCallbacks.push(cb);
  }

  async start(): Promise<void> {
    await this.refresh();
    if (!this.timer) {
      this.timer = setInterval(() => {
        void this.refresh();
      }, THIRTY_MINUTES_MS);
    }
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async refresh(): Promise<WeatherState> {
    if (!this.config.openWeatherApiKey) {
      return this.getState();
    }

    const url = new URL("https://api.openweathermap.org/data/2.5/weather");
    url.searchParams.set("q", this.config.weatherCity);
    url.searchParams.set("appid", this.config.openWeatherApiKey);
    url.searchParams.set("units", this.config.weatherUnits);

    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) {
        throw new Error(`OpenWeatherMap HTTP ${res.status}`);
      }
      const data = (await res.json()) as OpenWeatherResponse;
      const primary = data.weather?.[0];
      const rawTemp = data.main?.temp ?? 72;
      const tempF =
        this.config.weatherUnits === "metric"
          ? Math.round((rawTemp * 9) / 5 + 32)
          : Math.round(rawTemp);

      this.state = {
        city: data.name || this.config.weatherCity,
        condition: primary?.main || "Clear",
        description: primary?.description || "clear sky",
        tempF,
        icon: primary?.icon || "01d",
        source: "openweathermap",
        updatedAt: Date.now(),
      };
      this.emitUpdate();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[Weather] Refresh failed, using cached state: ${msg}`);
    }

    return this.getState();
  }

  setOverride(condition: string, tempF: number): WeatherState {
    const cleanCondition = condition.trim() || "Clear";
    const cleanTemp = Number.isFinite(tempF) ? Math.round(tempF) : 72;
    this.state = {
      city: this.state.city,
      condition: cleanCondition,
      description: `${cleanCondition.toLowerCase()} (manual override)`,
      tempF: cleanTemp,
      icon: cleanCondition.toLowerCase().includes("rain") ? "10d" : "01d",
      source: "override",
      updatedAt: Date.now(),
    };
    this.emitUpdate();
    return this.getState();
  }

  private emitUpdate(): void {
    const snapshot = this.getState();
    for (const cb of this.updateCallbacks) {
      cb(snapshot);
    }
  }
}
