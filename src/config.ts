import dotenv from 'dotenv';
import { GoogleGenAI } from '@google/genai';
dotenv.config();

const env = (key: string, fallback = '') => (process.env[key] || fallback).trim();
const digits = (value: string) => value.replace(/\D/g, '');
const intEnv = (key: string, fallback: number) => {
  const n = Number(env(key, String(fallback)));
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
};

export const config = {
  geminiKey: env('GEMINI_API_KEY'),
  mongoUri: env('MONGODB_URI'),
  phoneNumber: digits(env('PHONE_NUMBER')),
  ownerNumber: digits(env('OWNER_NUMBER')),
  pairingMethod: env('PAIRING_METHOD', 'code'),
  fontStyle: env('FONT_STYLE', 'sans'),
  timezone: env('TIMEZONE', 'Africa/Lagos'),
  botNames: env('BOT_NAMES', 'diorismos').toLowerCase().split(',').map((n) => n.trim()).filter(Boolean),
  dmMode: env('DM_MODE', 'all'),
  rejectCalls: env('REJECT_CALLS', 'true') === 'true',
  brainModel: env('BRAIN_MODEL', 'gemini-3.5-flash-lite'),
  fallbackModel: env('FALLBACK_MODEL', 'gemini-3.8-flash'),
  cfAccountId: env('CF_ACCOUNT_ID'),
  cfToken: env('CF_API_TOKEN'),
  voiceName: env('VOICE_NAME', 'bf_emma'),
  voiceSpeed: Number(env('VOICE_SPEED', '1')) || 1,
  // Nightly window with no model or image calls. Set QUIET_START=off to disable
  quietStart: env('QUIET_START', '23:30'),
  quietEnd: env('QUIET_END', '05:00'),
  quietTimezone: env('QUIET_TIMEZONE', 'Africa/Lagos'),
  // Selective group-reply limits for non-admin members
  memberCooldown: intEnv('MEMBER_COOLDOWN_SECONDS', 90),
  memberBudget: intEnv('MEMBER_REPLIES_PER_10_MIN', 6),
  port: Number(env('PORT', '3000'))
};

export function assertConfig(): void {
  const missing: string[] = [];
  if (!config.geminiKey) missing.push('GEMINI_API_KEY');
  if (!config.mongoUri) missing.push('MONGODB_URI');
  if (config.pairingMethod === 'code' && !config.phoneNumber) missing.push('PHONE_NUMBER');
  if (missing.length) {
    console.error(`Missing environment variables: ${missing.join(', ')}`);
    process.exit(1);
  }
  if (!config.ownerNumber) console.warn('OWNER_NUMBER is not set. Owner-only actions are disabled.');
}

let client: any;
export const gemini = (): any => (client ||= new GoogleGenAI({ apiKey: config.geminiKey }));
