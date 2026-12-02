/**
 * Institutional SoundEngine (fix-chunk-1 §7.3).
 * - Uses Kenney CC0 `.ogg` audio files from `/sounds/<file>.ogg` when present,
 *   with soft lowpass-filtered (2600 Hz) Web Audio ADSR synthesis as seamless fallback.
 * - Per-category toggles, volume (0..100), mute, and anti-spam cooldowns.
 * - Strictly ZERO sounds on hover, scroll, text input, or silent background WSS ticks.
 */

export type SoundCategory = "charts" | "trades" | "news" | "infrastructure";

export type SoundEventKey =
  | "priceAlert"
  | "mt5ZoneEnter"
  | "levelClick"
  | "orderOpened"
  | "tradeProfit"
  | "tradeLoss"
  | "marginWarning"
  | "liquidationSpike"
  | "highImpactNews"
  | "bridgeDisconnect"
  | "bridgeReconnect"
  | "vpnDisconnect"
  | "vpnReconnect"
  | "wsDisconnect"
  | "wsReconnect"
  | "robotStatusChange"
  | "snapshotCopy"
  | "macroCountdown"
  | "authSuccess"
  | "authError"
  | "authLogout"
  | "entityCreated"
  | "settingsSaved"
  | "entityDeleted"
  | "commandBarOpen";

export type SoundCueName =
  | "confirm"
  | "tradeOpen"
  | "tradeProfit"
  | "bigProfit"
  | "breakingNews"
  | "alert"
  | "alertWarn"
  | SoundEventKey;

export interface SoundConfig {
  muted: boolean;
  volume: number; // 0..100
  categories: Record<SoundCategory, boolean>;
}

const STORAGE_KEY = "ht_sound_config_v2";

const DEFAULT_CONFIG: SoundConfig = {
  muted: false,
  volume: 70,
  categories: {
    charts: true,
    trades: true,
    news: true,
    infrastructure: true,
  },
};

/** Kenney CC0 Interface Sounds file mapping (frontend/public/sounds/*.ogg) */
const KENNEY_FILE_MAP: Record<SoundEventKey, string> = {
  vpnDisconnect: "/sounds/error_001.ogg",
  vpnReconnect: "/sounds/confirmation_001.ogg",
  wsDisconnect: "/sounds/bong_001.ogg",
  wsReconnect: "/sounds/open_003.ogg",
  orderOpened: "/sounds/confirmation_001.ogg",
  tradeProfit: "/sounds/confirmation_002.ogg",
  tradeLoss: "/sounds/bong_001.ogg",
  bridgeDisconnect: "/sounds/error_001.ogg",
  bridgeReconnect: "/sounds/confirmation_001.ogg",
  marginWarning: "/sounds/error_001.ogg",
  robotStatusChange: "/sounds/question_001.ogg",
  priceAlert: "/sounds/glass_001.ogg",
  mt5ZoneEnter: "/sounds/pluck_001.ogg",
  liquidationSpike: "/sounds/drop_001.ogg",
  levelClick: "/sounds/tick_001.ogg",
  snapshotCopy: "/sounds/click_001.ogg",
  highImpactNews: "/sounds/pluck_002.ogg",
  macroCountdown: "/sounds/tick_004.ogg",
  authSuccess: "/sounds/confirmation_002.ogg",
  authError: "/sounds/error_001.ogg",
  authLogout: "/sounds/close_001.ogg",
  entityCreated: "/sounds/confirmation_001.ogg",
  settingsSaved: "/sounds/drop_001.ogg",
  entityDeleted: "/sounds/back_001.ogg",
  commandBarOpen: "/sounds/open_003.ogg",
};

const COOLDOWN_MS: Record<SoundEventKey, number> = {
  priceAlert: 1000,
  mt5ZoneEnter: 3000,
  levelClick: 100,
  orderOpened: 500,
  tradeProfit: 500,
  tradeLoss: 500,
  marginWarning: 10000,
  liquidationSpike: 2000,
  highImpactNews: 3000,
  bridgeDisconnect: 15000,
  bridgeReconnect: 5000,
  vpnDisconnect: 15000,
  vpnReconnect: 5000,
  wsDisconnect: 10000,
  wsReconnect: 4000,
  robotStatusChange: 4000,
  snapshotCopy: 200,
  macroCountdown: 5000,
  authSuccess: 500,
  authError: 500,
  authLogout: 500,
  entityCreated: 300,
  settingsSaved: 300,
  entityDeleted: 300,
  commandBarOpen: 300,
};

const EVENT_CATEGORY: Record<SoundEventKey, SoundCategory> = {
  priceAlert: "charts",
  mt5ZoneEnter: "charts",
  levelClick: "charts",
  liquidationSpike: "charts",
  snapshotCopy: "charts",
  orderOpened: "trades",
  tradeProfit: "trades",
  tradeLoss: "trades",
  marginWarning: "trades",
  robotStatusChange: "trades",
  highImpactNews: "news",
  macroCountdown: "news",
  bridgeDisconnect: "infrastructure",
  bridgeReconnect: "infrastructure",
  vpnDisconnect: "infrastructure",
  vpnReconnect: "infrastructure",
  wsDisconnect: "infrastructure",
  wsReconnect: "infrastructure",
  authSuccess: "infrastructure",
  authError: "infrastructure",
  authLogout: "infrastructure",
  entityCreated: "infrastructure",
  settingsSaved: "infrastructure",
  entityDeleted: "infrastructure",
  commandBarOpen: "infrastructure",
};

let audioCtx: AudioContext | null = null;
let unlocked = false;
const lastPlayedMap = new Map<string, number>();
const listeners = new Set<() => void>();
const oggUnavailable = new Set<string>();

function loadConfig(): SoundConfig {
  if (typeof window === "undefined") return { ...DEFAULT_CONFIG };
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_CONFIG };
    const parsed = JSON.parse(raw) as Partial<SoundConfig>;
    return {
      muted: Boolean(parsed.muted),
      volume: typeof parsed.volume === "number" ? Math.max(0, Math.min(100, parsed.volume)) : 70,
      categories: {
        ...DEFAULT_CONFIG.categories,
        ...(parsed.categories ?? {}),
      },
    };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

let currentConfig: SoundConfig = loadConfig();

function persistConfig() {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(currentConfig));
  } catch {
    // ignore
  }
  for (const fn of listeners) fn();
}

function getContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  if (audioCtx && audioCtx.state === "closed") {
    // Recreate cleanly after macOS sleep/wake or audio device reset
    audioCtx = null;
    decodedBuffers.clear();
    decodingInFlight.clear();
  }
  if (!audioCtx) {
    const Ctor =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return null;
    audioCtx = new Ctor();
  }
  return audioCtx;
}

async function ensureRunningContext(): Promise<AudioContext | null> {
  const ctx = getContext();
  if (!ctx) return null;
  if (ctx.state === "suspended") {
    try {
      await ctx.resume();
    } catch {
      return null;
    }
  }
  if (ctx.state === "closed") {
    audioCtx = null;
    decodedBuffers.clear();
    const fresh = getContext();
    if (!fresh) return null;
    if (fresh.state === "suspended") {
      try {
        await fresh.resume();
      } catch {
        return null;
      }
    }
    return fresh.state === "running" ? fresh : null;
  }
  return ctx.state === "running" ? ctx : null;
}

if (typeof window !== "undefined") {
  const unlock = () => {
    const ctx = getContext();
    if (!ctx) return;
    if (ctx.state === "suspended") {
      void ctx.resume().then(() => {
        unlocked = ctx.state === "running";
      }).catch(() => undefined);
    } else if (ctx.state === "running") {
      unlocked = true;
    }
  };
  window.addEventListener("pointerdown", unlock, { passive: true, capture: true });
  window.addEventListener("keydown", unlock, { passive: true, capture: true });
}

/** Soft lowpass-filtered (2600 Hz) Web Audio ADSR fallback tone */
function playToneOnContext(
  ctx: AudioContext,
  freq: number,
  startOffset: number,
  duration: number,
  peakGain: number,
  type: OscillatorType = "sine",
) {
  const masterScale = Math.max(0.02, currentConfig.volume / 100);
  const now = ctx.currentTime + startOffset;

  const osc = ctx.createOscillator();
  const filter = ctx.createBiquadFilter();
  const gain = ctx.createGain();

  osc.type = type;
  osc.frequency.setValueAtTime(freq, now);

  filter.type = "lowpass";
  filter.frequency.setValueAtTime(2600, now);

  gain.gain.setValueAtTime(0.0001, now);
  gain.gain.linearRampToValueAtTime(peakGain * masterScale, now + 0.012);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);

  osc.connect(filter);
  filter.connect(gain);
  gain.connect(ctx.destination);

  osc.start(now);
  osc.stop(now + duration + 0.02);
}

function canPlay(key: SoundEventKey, bypassMute = false): boolean {
  if (!bypassMute) {
    if (currentConfig.muted || currentConfig.volume <= 0) return false;
    const cat = EVENT_CATEGORY[key];
    if (!currentConfig.categories[cat]) return false;
  }
  const now = performance.now();
  const last = lastPlayedMap.get(key) ?? 0;
  if (!bypassMute && now - last < COOLDOWN_MS[key]) return false;
  lastPlayedMap.set(key, now);
  return true;
}

function synthesizeFallback(ctx: AudioContext, key: SoundEventKey) {
  switch (key) {
    case "priceAlert":
      playToneOnContext(ctx, 880, 0, 0.11, 0.09, "sine");
      playToneOnContext(ctx, 1174.66, 0.1, 0.16, 0.09, "sine");
      break;
    case "mt5ZoneEnter":
      playToneOnContext(ctx, 330, 0, 0.12, 0.08, "sine");
      break;
    case "levelClick":
    case "snapshotCopy":
      playToneOnContext(ctx, 1100, 0, 0.025, 0.04, "triangle");
      break;
    case "orderOpened":
    case "entityCreated":
    case "vpnReconnect":
    case "bridgeReconnect":
      playToneOnContext(ctx, 523.25, 0, 0.1, 0.08, "sine");
      playToneOnContext(ctx, 659.25, 0.08, 0.14, 0.08, "sine");
      break;
    case "tradeProfit":
    case "authSuccess":
      playToneOnContext(ctx, 587.33, 0, 0.09, 0.08, "sine");
      playToneOnContext(ctx, 880, 0.08, 0.16, 0.09, "sine");
      break;
    case "tradeLoss":
    case "wsDisconnect":
    case "entityDeleted":
      playToneOnContext(ctx, 349.23, 0, 0.12, 0.08, "triangle");
      playToneOnContext(ctx, 261.63, 0.1, 0.18, 0.08, "triangle");
      break;
    case "marginWarning":
    case "bridgeDisconnect":
    case "vpnDisconnect":
    case "authError":
      playToneOnContext(ctx, 440, 0, 0.12, 0.1, "triangle");
      playToneOnContext(ctx, 311.13, 0.13, 0.18, 0.1, "triangle");
      break;
    case "highImpactNews":
      playToneOnContext(ctx, 784, 0, 0.07, 0.07, "sine");
      playToneOnContext(ctx, 987.77, 0.08, 0.09, 0.08, "sine");
      break;
    case "liquidationSpike":
    case "settingsSaved":
      playToneOnContext(ctx, 622.25, 0, 0.09, 0.07, "sine");
      break;
    case "wsReconnect":
    case "commandBarOpen":
    case "macroCountdown":
    case "robotStatusChange":
    case "authLogout":
    default:
      playToneOnContext(ctx, 523.25, 0, 0.08, 0.06, "sine");
      break;
  }
}

const decodedBuffers = new Map<string, AudioBuffer>();
const decodingInFlight = new Map<string, Promise<AudioBuffer | null>>();

function clearDesktopMediaSession() {
  if (typeof navigator === "undefined") return;
  try {
    if ("mediaSession" in navigator && navigator.mediaSession) {
      navigator.mediaSession.metadata = null;
      navigator.mediaSession.playbackState = "none";
    }
  } catch {
    // ignore
  }
}

if (typeof window !== "undefined") {
  clearDesktopMediaSession();
}

async function loadAudioBuffer(ctx: AudioContext, url: string): Promise<AudioBuffer | null> {
  const cached = decodedBuffers.get(url);
  if (cached) return cached;
  if (oggUnavailable.has(url)) return null;
  const inflight = decodingInFlight.get(url);
  if (inflight) return inflight;

  const task = (async () => {
    try {
      const resp = await fetch(url, { cache: "force-cache" });
      if (resp.status === 404 || resp.status === 410) {
        oggUnavailable.add(url);
        return null;
      }
      if (!resp.ok) return null;
      const arr = await resp.arrayBuffer();
      const buf = await ctx.decodeAudioData(arr.slice(0));
      decodedBuffers.set(url, buf);
      return buf;
    } catch {
      // Do not permanently blacklist on transient WKWebView decode errors
      return null;
    } finally {
      decodingInFlight.delete(url);
    }
  })();

  decodingInFlight.set(url, task);
  return task;
}

async function playCue(key: SoundEventKey): Promise<void> {
  if (typeof window === "undefined") return;
  clearDesktopMediaSession();
  const ctx = await ensureRunningContext();
  if (!ctx) return;

  const oggUrl = KENNEY_FILE_MAP[key];
  if (oggUrl && !oggUnavailable.has(oggUrl)) {
    const playBuf = (buf: AudioBuffer) => {
      try {
        const src = ctx.createBufferSource();
        const gain = ctx.createGain();
        src.buffer = buf;
        gain.gain.setValueAtTime(Math.max(0.05, Math.min(1, currentConfig.volume / 100)), ctx.currentTime);
        src.connect(gain);
        gain.connect(ctx.destination);
        src.start(0);
      } catch {
        synthesizeFallback(ctx, key);
      }
    };

    const cached = decodedBuffers.get(oggUrl);
    if (cached) {
      playBuf(cached);
      return;
    }

    const buf = await loadAudioBuffer(ctx, oggUrl);
    if (buf && ctx.state === "running") {
      playBuf(buf);
    } else if (ctx.state === "running") {
      synthesizeFallback(ctx, key);
    }
    return;
  }

  synthesizeFallback(ctx, key);
}

let prefSyncTimer: number | null = null;
let prefSyncHandler: ((cfg: SoundConfig) => void) | null = null;

function schedulePreferenceSync() {
  if (typeof window === "undefined" || !prefSyncHandler) return;
  if (prefSyncTimer !== null) window.clearTimeout(prefSyncTimer);
  prefSyncTimer = window.setTimeout(() => {
    prefSyncTimer = null;
    prefSyncHandler?.({ ...currentConfig, categories: { ...currentConfig.categories } });
  }, 450);
}

export const soundEngine = {
  getConfig(): SoundConfig {
    return {
      ...currentConfig,
      categories: { ...currentConfig.categories },
    };
  },
  isUnlocked(): boolean {
    return unlocked && audioCtx?.state === "running";
  },
  setPreferenceSyncHandler(handler: ((cfg: SoundConfig) => void) | null) {
    prefSyncHandler = handler;
  },
  hydrateFromPreferences(remote: Partial<SoundConfig> | undefined | null) {
    if (!remote || typeof remote !== "object") return;
    currentConfig = {
      muted: typeof remote.muted === "boolean" ? remote.muted : currentConfig.muted,
      volume:
        typeof remote.volume === "number" && Number.isFinite(remote.volume)
          ? Math.max(0, Math.min(100, Math.round(remote.volume)))
          : currentConfig.volume,
      categories: {
        ...currentConfig.categories,
        ...(remote.categories && typeof remote.categories === "object" ? remote.categories : {}),
      },
    };
    persistConfig();
  },
  subscribe(fn: () => void): () => void {
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  },
  setMuted(muted: boolean) {
    currentConfig = { ...currentConfig, muted };
    persistConfig();
    schedulePreferenceSync();
  },
  toggleMute(): boolean {
    currentConfig = { ...currentConfig, muted: !currentConfig.muted };
    persistConfig();
    schedulePreferenceSync();
    return currentConfig.muted;
  },
  setVolume(volume: number) {
    currentConfig = { ...currentConfig, volume: Math.max(0, Math.min(100, Math.round(volume))) };
    persistConfig();
    schedulePreferenceSync();
  },
  setCategoryEnabled(category: SoundCategory, enabled: boolean) {
    currentConfig = {
      ...currentConfig,
      categories: { ...currentConfig.categories, [category]: enabled },
    };
    persistConfig();
    schedulePreferenceSync();
  },
  play(key: SoundEventKey, force = false) {
    if (!canPlay(key, force)) return;
    void playCue(key);
  },
  testCategory(category: SoundCategory) {
    const sample: Record<SoundCategory, SoundEventKey> = {
      charts: "priceAlert",
      trades: "tradeProfit",
      news: "highImpactNews",
      infrastructure: "bridgeReconnect",
    };
    void playCue(sample[category]);
  },

  // Backwards-compatible legacy API
  confirmEnable(enabled = true) {
    if (!enabled) return;
    this.play("bridgeReconnect", true);
  },
  tradeOpen(enabled: boolean) {
    if (!enabled) return;
    this.play("orderOpened");
  },
  tradeProfit(enabled: boolean) {
    if (!enabled) return;
    this.play("tradeProfit");
  },
  bigProfit(enabled: boolean) {
    if (!enabled) return;
    this.play("tradeProfit");
  },
  breakingNews(enabled: boolean) {
    if (!enabled) return;
    this.play("highImpactNews");
  },
  alert(enabled: boolean) {
    if (!enabled) return;
    this.play("priceAlert");
  },
  alertWarn(enabled: boolean) {
    if (!enabled) return;
    this.play("marginWarning");
  },
  previewCue(cue: SoundCueName) {
    const map: Record<string, SoundEventKey> = {
      confirm: "bridgeReconnect",
      tradeOpen: "orderOpened",
      tradeProfit: "tradeProfit",
      bigProfit: "tradeProfit",
      breakingNews: "highImpactNews",
      alert: "priceAlert",
      alertWarn: "marginWarning",
    };
    playCue(map[cue] ?? (cue as SoundEventKey));
  },
};
