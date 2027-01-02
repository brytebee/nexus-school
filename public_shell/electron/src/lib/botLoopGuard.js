"use strict";

const DEFAULT_WINDOW_MS = 10 * 60 * 1000;
const DEFAULT_BURST_WINDOW_MS = 60 * 1000;
const DEFAULT_BURST_MAX = 6;
const DEFAULT_MENU_EXEMPT_WINDOW_MS = 2 * 60 * 1000;
const DEFAULT_MENU_EXEMPT_MAX = 5;
const DEFAULT_PAUSE_COOLDOWN_MS = 60 * 60 * 1000;
const DEFAULT_UNREG_PAUSE_MS = 6 * 60 * 60 * 1000;
const DEFAULT_RAPID_BOT_GAP_MS = 2000;
const MAX_TRACKED_SENDERS = 5000;

const SHORT_MENU_KEYS = new Set(["0", "1", "2", "3", "menu", "home"]);

const PAUSE_MESSAGE =
  "⏸️ *Chat Paused*\n\n" +
  "We noticed the same message was repeated several times. " +
  "To avoid automated message loops, we've paused this session.\n\n" +
  "If you are a real person and still need help, please reply with a *different message* " +
  "(for example, *HELP* or your child's name) to start again.";

function normalizeLoopText(text) {
  return String(text || "").trim().toLowerCase().replace(/\s+/g, " ");
}

function isAlternatingLoop(recent) {
  if (!Array.isArray(recent) || recent.length < 4) return null;
  const [a1, b1, a2, b2] = recent.slice(-4);
  if (a1 && b1 && a1 !== b1 && a1 === a2 && b1 === b2) {
    return { textA: a1, textB: b1 };
  }
  return null;
}

class BotLoopGuard {
  constructor(options = {}) {
    this.windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
    this.burstWindowMs = options.burstWindowMs ?? DEFAULT_BURST_WINDOW_MS;
    this.burstMax = options.burstMax ?? DEFAULT_BURST_MAX;
    this.menuExemptWindowMs = options.menuExemptWindowMs ?? DEFAULT_MENU_EXEMPT_WINDOW_MS;
    this.menuExemptMax = options.menuExemptMax ?? DEFAULT_MENU_EXEMPT_MAX;
    this.pauseCooldownMs = options.pauseCooldownMs ?? DEFAULT_PAUSE_COOLDOWN_MS;
    this.unregPauseMs = options.unregPauseMs ?? DEFAULT_UNREG_PAUSE_MS;
    this.rapidBotGapMs = options.rapidBotGapMs ?? DEFAULT_RAPID_BOT_GAP_MS;
    this.maxSenders = options.maxSenders ?? MAX_TRACKED_SENDERS;
    this.store = new Map();
  }

  _key(schoolId, senderPhone) {
    return `${String(schoolId || "local")}:${String(senderPhone || "")}`;
  }

  _prune(now) {
    if (this.store.size <= this.maxSenders) return;
    for (const [k, entry] of this.store.entries()) {
      const stale = now - (entry.lastSeenAt || 0) > Math.max(this.windowMs, this.pauseCooldownMs);
      if (stale && entry.mode !== "paused_loop") this.store.delete(k);
    }
    while (this.store.size > this.maxSenders) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey === undefined) break;
      this.store.delete(oldestKey);
    }
  }

  _getOrCreate(key, now) {
    let entry = this.store.get(key);
    if (!entry) {
      entry = {
        mode: "active",
        lastText: "",
        repeatCount: 0,
        repeatTimestamps: [],
        recentTexts: [],
        timestamps: [],
        pausedText: "",
        pausedAltText: "",
        pausedUntil: 0,
        lastSentAt: 0,
        rapidReplyStreak: 0,
        lastSeenAt: now,
      };
      this.store.set(key, entry);
      this._prune(now);
    }
    return entry;
  }

  recordOutgoing(schoolId, senderPhone, now = Date.now()) {
    const key = this._key(schoolId, senderPhone);
    const entry = this._getOrCreate(key, now);
    entry.lastSentAt = now;
  }

  checkIncoming({ schoolId, senderPhone, text, isRegistered = true, now = Date.now() }) {
    const norm = normalizeLoopText(text);
    if (!norm) return { action: "drop", reason: "empty" };

    const key = this._key(schoolId, senderPhone);
    const entry = this._getOrCreate(key, now);
    entry.lastSeenAt = now;

    const windowCutoff = now - this.windowMs;
    entry.timestamps = entry.timestamps.filter((ts) => ts >= windowCutoff);
    entry.timestamps.push(now);

    const burstCount = entry.timestamps.filter((ts) => ts >= now - this.burstWindowMs).length;

    if (entry.lastSentAt > 0 && now - entry.lastSentAt <= this.rapidBotGapMs) {
      entry.rapidReplyStreak += 1;
    } else if (entry.lastSentAt > 0) {
      entry.rapidReplyStreak = 0;
    }

    if (entry.mode === "paused_loop") {
      if (now >= entry.pausedUntil) {
        entry.mode = "active";
        entry.pausedText = "";
        entry.pausedAltText = "";
        entry.repeatCount = 0;
        entry.repeatTimestamps = [];
        entry.recentTexts = [];
        entry.rapidReplyStreak = 0;
      } else {
        const matchesLooped =
          norm === entry.pausedText || (entry.pausedAltText && norm === entry.pausedAltText);
        if (matchesLooped) return { action: "drop", reason: "loop_suppressed" };
        if (burstCount > this.burstMax + 2) return { action: "drop", reason: "loop_burst_suppressed" };
        entry.mode = "active";
        entry.pausedText = "";
        entry.pausedAltText = "";
        entry.lastText = norm;
        entry.repeatCount = 1;
        entry.repeatTimestamps = [now];
        entry.recentTexts = [norm];
        entry.rapidReplyStreak = 0;
        return { action: "allow", resumed: true };
      }
    }

    if (now - (entry.repeatTimestamps[entry.repeatTimestamps.length - 1] || 0) > this.windowMs) {
      entry.repeatCount = 0;
      entry.repeatTimestamps = [];
      entry.recentTexts = [];
    }

    if (norm === entry.lastText) {
      entry.repeatCount += 1;
      entry.repeatTimestamps = entry.repeatTimestamps.filter((ts) => ts >= windowCutoff);
      entry.repeatTimestamps.push(now);
    } else {
      entry.lastText = norm;
      entry.repeatCount = 1;
      entry.repeatTimestamps = [now];
    }

    entry.recentTexts.push(norm);
    if (entry.recentTexts.length > 6) entry.recentTexts.shift();

    const triggerPause = (reason, altText = "") => {
      entry.mode = "paused_loop";
      entry.pausedText = norm;
      entry.pausedAltText = altText;
      entry.pausedUntil = now + (isRegistered ? this.pauseCooldownMs : this.unregPauseMs);
      return { action: "pause_notice", reason, clearSession: true, reply: PAUSE_MESSAGE };
    };

    const isShortMenuKey = isRegistered && SHORT_MENU_KEYS.has(norm);
    if (isShortMenuKey) {
      const recentMenuRepeats = entry.repeatTimestamps.filter(
        (ts) => ts >= now - this.menuExemptWindowMs
      ).length;
      if (recentMenuRepeats > this.menuExemptMax) return triggerPause("menu_burst_loop");
      if (burstCount > this.burstMax * 2) return triggerPause("burst_rate_exceeded");
      return { action: "allow" };
    }

    if (entry.rapidReplyStreak >= 3) return triggerPause("rapid_bot_ping_pong");

    const alt = isAlternatingLoop(entry.recentTexts);
    if (alt) return triggerPause("alternating_loop", alt.textA === norm ? alt.textB : alt.textA);

    if (entry.repeatCount > 3) return triggerPause("repeated_message_loop");
    if (burstCount > this.burstMax) return triggerPause("burst_rate_exceeded");

    return { action: "allow" };
  }

  clear(schoolId, senderPhone) {
    this.store.delete(this._key(schoolId, senderPhone));
  }
}

module.exports = {
  BotLoopGuard,
  PAUSE_MESSAGE,
  normalizeLoopText,
  isAlternatingLoop,
};
