import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AppConfig } from "../config.js";
import type { SpotifyPlaybackState } from "../interfaces/events.js";
import type { SpotifyAction } from "../interfaces/gesture.js";

const SPOTIFY_AUTH_URL = "https://accounts.spotify.com/authorize";
const SPOTIFY_TOKEN_URL = "https://accounts.spotify.com/api/token";
const SPOTIFY_API_BASE = "https://api.spotify.com/v1";

const SPOTIFY_SCOPES = [
  "user-read-playback-state",
  "user-modify-playback-state",
  "user-read-currently-playing",
  "user-library-modify",
  "user-library-read",
  "playlist-read-private",
].join(" ");

interface StoredTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  userDisplayName: string | null;
}

interface PendingPkceAuth {
  codeVerifier: string;
  createdAt: number;
}

export function generatePkcePair(): {
  codeVerifier: string;
  codeChallenge: string;
} {
  const codeVerifier = crypto.randomBytes(48).toString("base64url");
  const codeChallenge = crypto
    .createHash("sha256")
    .update(codeVerifier)
    .digest("base64url");
  return { codeVerifier, codeChallenge };
}

const SIMULATED_TRACKS = [
  {
    trackName: "Midnight Rain Study",
    artistName: "Lofi Girl & Kupla",
    albumName: "Rainy Afternoon Beats",
    contextLabel: "lo-fi playlist",
  },
  {
    trackName: "USC Trojaneer Groove",
    artistName: "Neon Analog",
    albumName: "Late Night Lab",
    contextLabel: "coding mix",
  },
  {
    trackName: "Solar Flare",
    artistName: "Odesza & Friends",
    albumName: "Daylight Sessions",
    contextLabel: "upbeat electronic",
  },
  {
    trackName: "Quiet Signals",
    artistName: "Nils Frahm",
    albumName: "Deep Focus",
    contextLabel: "focus playlist",
  },
];

export class SpotifyService {
  private tokens: StoredTokens | null = null;
  private readonly pendingStates = new Map<string, PendingPkceAuth>();
  private simulatedTrackIdx = 0;
  private currentTrackId: string | null = null;
  private playback: SpotifyPlaybackState;
  private readonly stateCallbacks: Array<(state: SpotifyPlaybackState) => void> =
    [];

  constructor(private readonly config: AppConfig) {
    const first = SIMULATED_TRACKS[0]!;
    this.playback = {
      connected: false,
      simulationMode: true,
      userDisplayName: null,
      trackName: first.trackName,
      artistName: first.artistName,
      albumName: first.albumName,
      albumArtUrl: null,
      contextLabel: first.contextLabel,
      isPlaying: true,
      volumePercent: 60,
      likedCurrentTrack: false,
      deviceName: "Simulated Laptop Player",
      updatedAt: Date.now(),
    };

    this.loadTokensFromDisk();
  }

  onStateChange(cb: (state: SpotifyPlaybackState) => void): void {
    this.stateCallbacks.push(cb);
  }

  isConfigured(): boolean {
    return Boolean(this.config.spotifyClientId);
  }

  isConnected(): boolean {
    return Boolean(this.tokens?.accessToken);
  }

  getPlaybackState(): SpotifyPlaybackState {
    return { ...this.playback };
  }

  getCurrentlyPlayingLabel(): string {
    if (!this.playback.trackName) {
      return this.playback.contextLabel || "no active track";
    }
    return `${this.playback.trackName} by ${this.playback.artistName} (${this.playback.contextLabel})`;
  }

  createLoginUrl(): string {
    if (!this.config.spotifyClientId) {
      throw new Error(
        "SPOTIFY_CLIENT_ID is not configured in .env. Add your Spotify App Client ID first.",
      );
    }

    const state = crypto.randomBytes(16).toString("hex");
    const { codeVerifier, codeChallenge } = generatePkcePair();
    this.pendingStates.set(state, { codeVerifier, createdAt: Date.now() });

    // Prune stale auth states older than 10 minutes
    const cutoff = Date.now() - 10 * 60 * 1000;
    for (const [key, entry] of this.pendingStates) {
      if (entry.createdAt < cutoff) this.pendingStates.delete(key);
    }

    const url = new URL(SPOTIFY_AUTH_URL);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", this.config.spotifyClientId);
    url.searchParams.set("scope", SPOTIFY_SCOPES);
    url.searchParams.set("redirect_uri", this.config.spotifyRedirectUri);
    url.searchParams.set("state", state);
    url.searchParams.set("code_challenge_method", "S256");
    url.searchParams.set("code_challenge", codeChallenge);
    return url.toString();
  }

  async handleCallback(code: string, state: string): Promise<SpotifyPlaybackState> {
    const pending = this.pendingStates.get(state);
    if (!pending) {
      throw new Error("Invalid or expired OAuth state");
    }
    this.pendingStates.delete(state);

    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: this.config.spotifyRedirectUri,
      client_id: this.config.spotifyClientId,
      code_verifier: pending.codeVerifier,
    });

    const res = await fetch(SPOTIFY_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`Spotify token exchange failed (${res.status}): ${errText}`);
    }

    const tokenJson = (await res.json()) as {
      access_token: string;
      refresh_token: string;
      expires_in: number;
    };

    this.tokens = {
      accessToken: tokenJson.access_token,
      refreshToken: tokenJson.refresh_token,
      expiresAt: Date.now() + tokenJson.expires_in * 1000 - 30_000,
      userDisplayName: null,
    };

    await this.fetchProfileName();
    this.saveTokensToDisk();
    await this.syncCurrentlyPlaying();
    return this.getPlaybackState();
  }

  logout(): SpotifyPlaybackState {
    this.tokens = null;
    if (fs.existsSync(this.config.spotifyTokenPath)) {
      fs.unlinkSync(this.config.spotifyTokenPath);
    }
    this.playback = {
      ...this.playback,
      connected: false,
      simulationMode: true,
      userDisplayName: null,
      deviceName: "Simulated Laptop Player",
      updatedAt: Date.now(),
    };
    this.emitState();
    return this.getPlaybackState();
  }

  async syncCurrentlyPlaying(): Promise<SpotifyPlaybackState> {
    if (!this.tokens) return this.getPlaybackState();

    try {
      const res = await this.spotifyFetch("/me/player");
      if (res.status === 204) {
        this.playback = {
          ...this.playback,
          connected: true,
          simulationMode: false,
          deviceName: "No active Spotify device",
          updatedAt: Date.now(),
        };
        this.emitState();
        return this.getPlaybackState();
      }
      if (!res.ok) return this.getPlaybackState();

      const data = (await res.json()) as {
        is_playing?: boolean;
        device?: { name?: string; volume_percent?: number };
        context?: { type?: string };
        item?: {
          id?: string;
          name?: string;
          artists?: Array<{ name?: string }>;
          album?: { name?: string; images?: Array<{ url?: string }> };
        };
      };

      this.currentTrackId = data.item?.id ?? null;
      this.playback = {
        ...this.playback,
        connected: true,
        simulationMode: false,
        trackName: data.item?.name || this.playback.trackName,
        artistName:
          data.item?.artists?.map((a) => a.name).filter(Boolean).join(", ") ||
          this.playback.artistName,
        albumName: data.item?.album?.name || this.playback.albumName,
        albumArtUrl: data.item?.album?.images?.[0]?.url ?? null,
        contextLabel: data.context?.type
          ? `${data.context.type}`
          : this.playback.contextLabel,
        isPlaying: Boolean(data.is_playing),
        volumePercent:
          data.device?.volume_percent ?? this.playback.volumePercent,
        deviceName: data.device?.name || "Spotify Connect",
        updatedAt: Date.now(),
      };
      this.emitState();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[Spotify] syncCurrentlyPlaying failed: ${msg}`);
    }
    return this.getPlaybackState();
  }

  async executeAction(action: SpotifyAction): Promise<SpotifyPlaybackState> {
    if (action === "alert") {
      return this.getPlaybackState();
    }

    if (!this.tokens) {
      return this.executeSimulatedAction(action);
    }

    try {
      await this.executeRealSpotifyAction(action);
      await this.syncCurrentlyPlaying();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[Spotify] API action '${action}' failed (${msg}), updating local state`);
      this.executeSimulatedAction(action, false);
    }

    return this.getPlaybackState();
  }

  private async executeRealSpotifyAction(action: SpotifyAction): Promise<void> {
    switch (action) {
      case "next":
        await this.ensureOk(await this.spotifyFetch("/me/player/next", "POST"));
        break;
      case "previous":
        await this.ensureOk(await this.spotifyFetch("/me/player/previous", "POST"));
        break;
      case "play":
        await this.ensureOk(await this.spotifyFetch("/me/player/play", "PUT"));
        this.playback.isPlaying = true;
        break;
      case "pause":
        await this.ensureOk(await this.spotifyFetch("/me/player/pause", "PUT"));
        this.playback.isPlaying = false;
        break;
      case "play_pause": {
        await this.syncCurrentlyPlaying();
        const endpoint = this.playback.isPlaying
          ? "/me/player/pause"
          : "/me/player/play";
        await this.ensureOk(await this.spotifyFetch(endpoint, "PUT"));
        this.playback.isPlaying = !this.playback.isPlaying;
        break;
      }
      case "volume_up": {
        const nextVol = Math.min(100, this.playback.volumePercent + 10);
        await this.ensureOk(
          await this.spotifyFetch(
            `/me/player/volume?volume_percent=${nextVol}`,
            "PUT",
          ),
        );
        this.playback.volumePercent = nextVol;
        break;
      }
      case "volume_down": {
        const nextVol = Math.max(0, this.playback.volumePercent - 10);
        await this.ensureOk(
          await this.spotifyFetch(
            `/me/player/volume?volume_percent=${nextVol}`,
            "PUT",
          ),
        );
        this.playback.volumePercent = nextVol;
        break;
      }
      case "liked": {
        if (!this.currentTrackId) {
          await this.syncCurrentlyPlaying();
        }
        if (this.currentTrackId) {
          await this.ensureOk(
            await this.spotifyFetch(
              `/me/tracks?ids=${encodeURIComponent(this.currentTrackId)}`,
              "PUT",
            ),
          );
          this.playback.likedCurrentTrack = true;
        }
        break;
      }
      case "playlist:focus":
      case "playlist:party":
      case "playlist:sleep": {
        const mood = action.split(":")[1] as "focus" | "party" | "sleep";
        const configuredUri = this.config.spotifyPlaylists[mood];
        const contextUri =
          configuredUri || (await this.findMoodPlaylistUri(mood));
        if (contextUri) {
          await this.ensureOk(
            await this.spotifyFetch("/me/player/play", "PUT", {
              context_uri: contextUri,
            }),
          );
          this.playback.contextLabel = `${mood} playlist`;
          this.playback.isPlaying = true;
        }
        break;
      }
    }
  }

  private async findMoodPlaylistUri(
    mood: "focus" | "party" | "sleep",
  ): Promise<string | null> {
    const res = await this.spotifyFetch(
      `/search?q=${encodeURIComponent(mood)}&type=playlist&limit=1`,
    );
    if (!res.ok) return null;
    const data = (await res.json()) as {
      playlists?: { items?: Array<{ uri?: string } | null> };
    };
    return data.playlists?.items?.[0]?.uri ?? null;
  }

  private executeSimulatedAction(
    action: SpotifyAction,
    emit = true,
  ): SpotifyPlaybackState {
    switch (action) {
      case "next": {
        this.simulatedTrackIdx =
          (this.simulatedTrackIdx + 1) % SIMULATED_TRACKS.length;
        const track = SIMULATED_TRACKS[this.simulatedTrackIdx]!;
        this.playback = {
          ...this.playback,
          ...track,
          isPlaying: true,
          likedCurrentTrack: false,
        };
        break;
      }
      case "previous": {
        this.simulatedTrackIdx =
          (this.simulatedTrackIdx - 1 + SIMULATED_TRACKS.length) %
          SIMULATED_TRACKS.length;
        const track = SIMULATED_TRACKS[this.simulatedTrackIdx]!;
        this.playback = {
          ...this.playback,
          ...track,
          isPlaying: true,
          likedCurrentTrack: false,
        };
        break;
      }
      case "play":
        this.playback.isPlaying = true;
        break;
      case "pause":
        this.playback.isPlaying = false;
        break;
      case "play_pause":
        this.playback.isPlaying = !this.playback.isPlaying;
        break;
      case "volume_up":
        this.playback.volumePercent = Math.min(
          100,
          this.playback.volumePercent + 10,
        );
        break;
      case "volume_down":
        this.playback.volumePercent = Math.max(
          0,
          this.playback.volumePercent - 10,
        );
        break;
      case "liked":
        this.playback.likedCurrentTrack = true;
        break;
      case "playlist:focus":
        this.playback = {
          ...this.playback,
          trackName: "Rainy Lo-Fi Concentration",
          artistName: "Chillhop Music",
          albumName: "Focus Essentials",
          contextLabel: "focus playlist",
          isPlaying: true,
        };
        break;
      case "playlist:party":
        this.playback = {
          ...this.playback,
          trackName: "Golden Hour Energy",
          artistName: "Fred again..",
          albumName: "Actual Life",
          contextLabel: "party playlist",
          isPlaying: true,
        };
        break;
      case "playlist:sleep":
        this.playback = {
          ...this.playback,
          trackName: "Weightless Horizon",
          artistName: "Max Richter",
          albumName: "Sleep",
          contextLabel: "sleep playlist",
          isPlaying: true,
        };
        break;
    }

    this.playback.updatedAt = Date.now();
    if (emit) this.emitState();
    return this.getPlaybackState();
  }

  private async fetchProfileName(): Promise<void> {
    if (!this.tokens) return;
    try {
      const res = await this.spotifyFetch("/me");
      if (!res.ok) return;
      const data = (await res.json()) as { display_name?: string; id?: string };
      this.tokens.userDisplayName = data.display_name || data.id || null;
      this.playback.userDisplayName = this.tokens.userDisplayName;
      this.playback.connected = true;
      this.playback.simulationMode = false;
    } catch {
      // Ignore profile fetch failures
    }
  }

  private async getValidAccessToken(): Promise<string> {
    if (!this.tokens) {
      throw new Error("Spotify not authenticated");
    }
    if (Date.now() < this.tokens.expiresAt) {
      return this.tokens.accessToken;
    }

    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: this.tokens.refreshToken,
      client_id: this.config.spotifyClientId,
    });

    const res = await fetch(SPOTIFY_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    });
    if (!res.ok) {
      throw new Error(`Spotify token refresh failed (${res.status})`);
    }
    const refreshed = (await res.json()) as {
      access_token: string;
      refresh_token?: string;
      expires_in: number;
    };

    this.tokens = {
      ...this.tokens,
      accessToken: refreshed.access_token,
      refreshToken: refreshed.refresh_token || this.tokens.refreshToken,
      expiresAt: Date.now() + refreshed.expires_in * 1000 - 30_000,
    };
    this.saveTokensToDisk();
    return this.tokens.accessToken;
  }

  private async spotifyFetch(
    endpointPath: string,
    method: "GET" | "POST" | "PUT" = "GET",
    jsonBody?: unknown,
  ): Promise<Response> {
    const token = await this.getValidAccessToken();
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
    };
    let body: string | undefined;
    if (jsonBody !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(jsonBody);
    }

    const init: RequestInit = {
      method,
      headers,
      signal: AbortSignal.timeout(8000),
    };
    if (body !== undefined) {
      init.body = body;
    }

    return fetch(`${SPOTIFY_API_BASE}${endpointPath}`, init);
  }

  private async ensureOk(res: Response): Promise<void> {
    if (res.ok || res.status === 204) return;
    const text = await res.text().catch(() => "");
    throw new Error(`Spotify API HTTP ${res.status}: ${text.slice(0, 160)}`);
  }

  private loadTokensFromDisk(): void {
    try {
      if (!fs.existsSync(this.config.spotifyTokenPath)) return;
      const parsed = JSON.parse(
        fs.readFileSync(this.config.spotifyTokenPath, "utf8"),
      ) as StoredTokens;
      if (parsed.accessToken && parsed.refreshToken) {
        this.tokens = parsed;
        this.playback.connected = true;
        this.playback.simulationMode = false;
        this.playback.userDisplayName = parsed.userDisplayName;
      }
    } catch (err) {
      console.warn("[Spotify] Could not load persisted tokens:", err);
    }
  }

  private saveTokensToDisk(): void {
    if (!this.tokens) return;
    const dir = path.dirname(this.config.spotifyTokenPath);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      this.config.spotifyTokenPath,
      JSON.stringify(this.tokens, null, 2),
      "utf8",
    );
  }

  private emitState(): void {
    const snapshot = this.getPlaybackState();
    for (const cb of this.stateCallbacks) {
      cb(snapshot);
    }
  }
}
