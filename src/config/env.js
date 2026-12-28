import "dotenv/config";
import { logFallback } from "../utils/fallbacks.js";

function durationFromEnv(name, defaultValue) {
  const rawValue = process.env[name];
  if (rawValue === undefined || rawValue === "") {
    logFallback(`default ${name}`, {
      trigger: `${name} is not configured in the environment.`,
      action: `Use the specified default of ${defaultValue} milliseconds.`,
      userHears: "No spoken message; this config only sets session timing.",
    });
    return defaultValue;
  }

  const value = Number(rawValue);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer number of milliseconds.`);
  }
  return value;
}

function vadThresholdFromEnv() {
  const rawValue = process.env.VAD_THRESHOLD;
  if (rawValue === undefined || rawValue === "") {
    logFallback("default VAD_THRESHOLD", {
      trigger: "VAD_THRESHOLD is not configured in the environment.",
      action: "Use a server VAD threshold of 0.5. The Pi removes echo and room noise before sending, so quiet speech from 1 m away must still count; operators can tune it.",
      userHears: "No spoken message; this setting controls speech detection.",
    });
    return 0.5;
  }
  const value = Number(rawValue);
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error("VAD_THRESHOLD must be a number between 0 and 1.");
  }
  return value;
}

function vadDurationFromEnv(name, defaultValue) {
  const rawValue = process.env[name];
  if (rawValue === undefined || rawValue === "") {
    logFallback(`default ${name}`, {
      trigger: `${name} is not configured in the environment.`,
      action: `Use the starting server VAD value of ${defaultValue} milliseconds; operators can tune it for room noise and speaking cadence.`,
      userHears: "No spoken message; this setting controls speech detection.",
    });
    return defaultValue;
  }
  const value = Number(rawValue);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative integer number of milliseconds.`);
  }
  return value;
}

function noiseReductionFromEnv() {
  const rawValue = process.env.REALTIME_NOISE_REDUCTION;
  if (rawValue === undefined || rawValue === "") {
    logFallback("default REALTIME_NOISE_REDUCTION", {
      trigger: "REALTIME_NOISE_REDUCTION is not configured in the environment.",
      action: "Use far_field, which suits a user standing about 1 m from the mirror.",
      userHears: "No spoken message; this setting controls input audio clean-up.",
    });
    return { type: "far_field" };
  }
  if (rawValue === "off") return null;
  if (!["near_field", "far_field"].includes(rawValue)) {
    throw new Error("REALTIME_NOISE_REDUCTION must be near_field, far_field, or off.");
  }
  return { type: rawValue };
}

if (!process.env.OPENAI_API_KEY) throw new Error("OPENAI_API_KEY must be configured.");
if (!process.env.REALTIME_MODEL) throw new Error("REALTIME_MODEL must be configured.");
if (!process.env.REALTIME_VOICE) throw new Error("REALTIME_VOICE must be configured.");

export const config = Object.freeze({
  openaiApiKey: process.env.OPENAI_API_KEY,
  realtimeModel: process.env.REALTIME_MODEL,
  realtimeVoice: process.env.REALTIME_VOICE,
  databaseUrlUnpooled: process.env.DATABASE_URL_UNPOOLED,
  idleMs: durationFromEnv("IDLE_MS", 30_000),
  maxMs: durationFromEnv("MAX_MS", 600_000),
  analyzeTimeoutMs: durationFromEnv("ANALYZE_TIMEOUT_MS", 30_000),
  reportRetryBaseMs: durationFromEnv("REPORT_RETRY_BASE_MS", 500),
  noiseReduction: noiseReductionFromEnv(),
  vadThreshold: vadThresholdFromEnv(),
  vadSilenceDurationMs: vadDurationFromEnv("VAD_SILENCE_DURATION_MS", 700),
  vadPrefixPaddingMs: vadDurationFromEnv("VAD_PREFIX_PADDING_MS", 300),
});

if (config.maxMs > 3_600_000) {
  throw new Error("MAX_MS cannot exceed OpenAI Realtime's 60-minute session limit.");
}
