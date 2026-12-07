import type { AppConfig, LlmProviderMode } from "../config.js";
import type { LLMInferenceTrace, WeatherState } from "../interfaces/events.js";
import {
  LLM_ALLOWED_ACTIONS,
  type LLMAllowedAction,
} from "../interfaces/gesture.js";

const SYSTEM_PROMPT =
  "You are an intelligent gesture interpreter for a Spotify controller. The user has performed a sequence of gestures that the classifier could not confidently identify. Given the sequence and current context, infer the most likely Spotify command. Respond with ONLY one token from the allowed list and nothing else.";

const ACTION_REGEX = new RegExp(
  `\\b(${LLM_ALLOWED_ACTIONS.map((a) => a.replace(":", "\\:")).join("|")})\\b`,
  "i",
);

export function parseLlmAction(rawResponse: string): LLMAllowedAction | null {
  const normalized = rawResponse.trim().toLowerCase();
  for (const allowed of LLM_ALLOWED_ACTIONS) {
    if (normalized === allowed) return allowed;
  }
  const match = ACTION_REGEX.exec(normalized);
  if (!match?.[1]) return null;
  const candidate = match[1].toLowerCase();
  return (LLM_ALLOWED_ACTIONS as readonly string[]).includes(candidate)
    ? (candidate as LLMAllowedAction)
    : null;
}

export interface LlmInferContext {
  gestureSequence: string[];
  currentlyPlaying: string;
  weather: WeatherState;
  recentCommands: string[];
}

export class LlmService {
  constructor(private readonly config: AppConfig) {}

  resolveActiveProvider(): Exclude<LlmProviderMode, "auto"> {
    if (this.config.llmProvider !== "auto") {
      return this.config.llmProvider;
    }
    if (this.config.geminiApiKey) return "gemini";
    if (this.config.groqApiKey) return "groq";
    if (this.config.openrouterApiKey) return "openrouter";
    return "mock";
  }

  buildPrompts(ctx: LlmInferContext): { systemPrompt: string; userPrompt: string } {
    const seqStr = `[${ctx.gestureSequence.join(", ")}]`;
    const recentStr =
      ctx.recentCommands.length > 0
        ? `[${ctx.recentCommands.join(", ")}]`
        : "none";
    const weatherStr = `${ctx.weather.condition.toLowerCase()}, ${ctx.weather.tempF}°F`;
    const allowedStr = `[${LLM_ALLOWED_ACTIONS.join(", ")}]`;

    const userPrompt = [
      `Gesture sequence: ${seqStr}.`,
      `Currently playing: ${ctx.currentlyPlaying}.`,
      `Weather: ${weatherStr}.`,
      `Recent commands: ${recentStr}.`,
      `Respond with exactly one of: ${allowedStr}`,
    ].join("\n");

    return { systemPrompt: SYSTEM_PROMPT, userPrompt };
  }

  async inferIntent(ctx: LlmInferContext): Promise<LLMInferenceTrace> {
    const startedAt = Date.now();
    const provider = this.resolveActiveProvider();
    const { systemPrompt, userPrompt } = this.buildPrompts(ctx);

    let rawResponse = "";
    let modelName = "heuristic-v1";
    let usedFallbackMock = provider === "mock";

    if (provider !== "mock") {
      try {
        const result = await this.callProvider(provider, systemPrompt, userPrompt, 32, 0.1);
        rawResponse = result.raw;
        modelName = result.model;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[LLM:${provider}] Call failed (${msg}), falling back to local heuristic`);
        usedFallbackMock = true;
      }
    }

    let parsed = rawResponse ? parseLlmAction(rawResponse) : null;
    if (!parsed) {
      parsed = this.heuristicFallback(ctx);
      if (!rawResponse) {
        rawResponse = parsed;
      }
      usedFallbackMock = true;
    }

    return {
      provider: usedFallbackMock && provider !== "mock" ? `${provider}->mock` : provider,
      model: modelName,
      systemPrompt,
      userPrompt,
      rawResponse,
      parsedAction: parsed,
      latencyMs: Date.now() - startedAt,
      usedFallbackMock,
      timestamp: Date.now(),
    };
  }

  private async callProvider(
    provider: Exclude<LlmProviderMode, "auto" | "mock">,
    systemPrompt: string,
    userPrompt: string,
    maxTokens = 32,
    temperature = 0.1,
  ): Promise<{ raw: string; model: string }> {
    switch (provider) {
      case "gemini":
        return this.callGemini(systemPrompt, userPrompt, maxTokens, temperature);
      case "groq":
        return this.callOpenAiCompatible(
          "https://api.groq.com/openai/v1/chat/completions",
          this.config.groqApiKey,
          this.config.groqModel,
          systemPrompt,
          userPrompt,
          maxTokens,
          temperature,
        );
      case "openrouter":
        return this.callOpenAiCompatible(
          "https://openrouter.ai/api/v1/chat/completions",
          this.config.openrouterApiKey,
          this.config.openrouterModel,
          systemPrompt,
          userPrompt,
          maxTokens,
          temperature,
        );
      case "ollama":
        return this.callOllama(systemPrompt, userPrompt, temperature);
    }
  }

  private async callGemini(
    systemPrompt: string,
    userPrompt: string,
    maxTokens = 32,
    temperature = 0.1,
  ): Promise<{ raw: string; model: string }> {
    if (!this.config.geminiApiKey) {
      throw new Error("GEMINI_API_KEY is not set");
    }
    const model = this.config.geminiModel;
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(this.config.geminiApiKey)}`;

    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: "user", parts: [{ text: userPrompt }] }],
        generationConfig: { temperature, maxOutputTokens: maxTokens },
      }),
      signal: AbortSignal.timeout(10000),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`Gemini HTTP ${res.status}: ${text.slice(0, 160)}`);
    }

    const data = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const raw = data.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || "";
    return { raw, model };
  }

  private async callOpenAiCompatible(
    endpoint: string,
    apiKey: string,
    model: string,
    systemPrompt: string,
    userPrompt: string,
    maxTokens = 32,
    temperature = 0.1,
  ): Promise<{ raw: string; model: string }> {
    if (!apiKey) {
      throw new Error(`API key missing for ${endpoint}`);
    }
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        temperature,
        max_tokens: maxTokens,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
      }),
      signal: AbortSignal.timeout(10000),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`HTTP ${res.status}: ${text.slice(0, 160)}`);
    }

    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const raw = data.choices?.[0]?.message?.content?.trim() || "";
    return { raw, model };
  }

  private async callOllama(
    systemPrompt: string,
    userPrompt: string,
    temperature = 0.1,
  ): Promise<{ raw: string; model: string }> {
    const base = this.config.ollamaUrl.replace(/\/$/, "");
    const model = this.config.ollamaModel;
    const res = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        stream: false,
        options: { temperature },
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
      }),
      signal: AbortSignal.timeout(12000),
    });

    if (!res.ok) {
      throw new Error(`Ollama HTTP ${res.status}`);
    }
    const data = (await res.json()) as { message?: { content?: string } };
    return { raw: data.message?.content?.trim() || "", model };
  }

  heuristicFallback(ctx: LlmInferContext): LLMAllowedAction {
    const seq = ctx.gestureSequence.map((g) => g.toLowerCase());
    const joined = seq.join(" ");
    const weather = ctx.weather.condition.toLowerCase();

    if (joined.includes("vol_up") || joined.includes("point_up") || joined.includes("one_finger_up")) {
      if (seq.length >= 2 && joined.includes("hold_palm")) {
        return weather.includes("rain") || weather.includes("cloud")
          ? "playlist:focus"
          : "playlist:party";
      }
      return "volume_up";
    }
    if (joined.includes("vol_down") || joined.includes("point_down") || joined.includes("thumb_down")) {
      return "volume_down";
    }
    if (joined.includes("swipe_right") || joined.includes("wave_right") || joined.includes("thumb_right")) {
      return "next";
    }
    if (joined.includes("swipe_left") || joined.includes("wave_left") || joined.includes("thumb_left")) {
      return "previous";
    }
    if (joined.includes("heart") || joined.includes("thumb")) {
      return "liked";
    }
    if (joined.includes("sleep") || ctx.weather.tempF < 50) {
      return "playlist:sleep";
    }
    if (weather.includes("rain") || weather.includes("drizzle") || weather.includes("mist")) {
      return "playlist:focus";
    }
    if (weather.includes("clear") || weather.includes("sun")) {
      return ctx.weather.tempF >= 72 ? "playlist:party" : "playlist:focus";
    }
    return "pause";
  }
}
