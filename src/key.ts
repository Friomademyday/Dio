import crypto from 'crypto';
import { config, gemini } from './config.js';
import { GoogleGenAI } from '@google/genai';
import { collection } from './store.js';

/* Gemini key slots: "default" is the Railway key, 1 to 10 are added from WhatsApp.
   Google counts limits per PROJECT, so two keys from one project share one allowance. */

export const SLOTS = 10;
const DEFAULT_LIMITS: Record<string, number> = { 'gemini-3.5-flash-lite': 500, 'gemini-3.8-flash': 20 };

export interface Slot { id: number; key: string; status: 'ok' | 'invalid' | 'unchecked'; note?: string; checked?: Date; blocked: Record<string, number>; }

let notify: (text: string) => Promise<any> = async () => undefined;
export const setNotifier = (fn: typeof notify) => { notify = fn; };

const clients = new Map<string, any>();
const clientFor = (slot: Slot) => {
  if (slot.id === 0) return gemini();
  if (!clients.has(slot.key)) clients.set(slot.key, new GoogleGenAI({ apiKey: slot.key }));
  return clients.get(slot.key);
};

/* Saved keys are encrypted so a database leak does not hand them over */
const secret = () => crypto.createHash('sha256').update(process.env.KEY_SECRET || config.mongoUri).digest();
function seal(value: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', secret(), iv);
  const data = Buffer.concat([cipher.update(value, 'utf-8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), data].map((b) => b.toString('base64')).join('.');
}
function open(sealed: string): string {
  const [iv, tag, data] = sealed.split('.').map((p) => Buffer.from(p, 'base64'));
  const decipher = crypto.createDecipheriv('aes-256-gcm', secret(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf-8');
}

export const mask = (key: string) => (key ? `…${key.slice(-4)}` : '');
const field = (model: string) => model.replace(/\./g, '_');

export async function slots(): Promise<Slot[]> {
  const rows = await collection('keys').find({}).toArray();
  const byId = new Map<number, any>(rows.map((r: any) => [Number(r._id), r]));
  const out: Slot[] = [];
  for (let id = 0; id <= SLOTS; id++) {
    const row = byId.get(id);
    let key = id === 0 ? config.geminiKey : '';
    if (id && row?.sealed) {
      try { key = open(row.sealed); } catch { console.error(`Key slot ${id} cannot be read. Add it again.`); }
    }
    if (key) out.push({ id, key, status: row?.status || 'unchecked', note: row?.note, checked: row?.checked, blocked: row?.blocked || {} });
  }
  return out;
}

const save = (id: number, patch: any) => collection('keys').updateOne({ _id: id }, { $set: patch }, { upsert: true });

export async function preferred(): Promise<number | null> {
  const row = await collection('keys').findOne({ _id: 'preferred' });
  return row?.slot ?? null;
}
export const prefer = (slot: number | null) => save('preferred' as any, { slot });

/** Asks Google whether the key is accepted. Listing models uses none of the generation allowance. */
export async function validate(key: string): Promise<{ status: Slot['status']; note: string }> {
  try {
    const res = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1', {
      headers: { 'x-goog-api-key': key },
      signal: AbortSignal.timeout(15000)
    });
    if (res.ok) return { status: 'ok', note: 'accepted' };
    const body: any = await res.json().catch(() => ({}));
    const why = String(body.error?.message || res.statusText).slice(0, 120);
    return [400, 401, 403].includes(res.status) ? { status: 'invalid', note: why } : { status: 'unchecked', note: `Google said ${res.status}` };
  } catch {
    return { status: 'unchecked', note: 'could not reach Google' };
  }
}

export async function addKey(id: number, key: string): Promise<{ status: Slot['status']; note: string }> {
  const result = await validate(key);
  if (result.status !== 'invalid') await save(id, { sealed: seal(key), ...result, checked: new Date(), blocked: {} });
  return result;
}
export const removeKey = (id: number) => collection('keys').deleteOne({ _id: id });

/** Re-tests every slot and tells the owner about any that has gone bad. */
export async function checkKeys(): Promise<Slot[]> {
  for (const slot of await slots()) {
    const result = await validate(slot.key);
    if (result.status === 'unchecked') continue;
    await save(slot.id, { ...result, checked: new Date() });
    if (result.status === 'invalid' && slot.status !== 'invalid') await notify(`Key in ${name(slot.id)} is no longer accepted: ${result.note}`);
  }
  return slots();
}

export const name = (id: number) => (id === 0 ? 'the default slot' : `slot ${id}`);

/** Gemini's daily allowance resets at midnight Pacific time. */
export function nextReset(now = Date.now()): number {
  const [h, m, s] = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Los_Angeles', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
    .format(now).split(':').map(Number);
  return now + (86400 - (h * 3600 + m * 60 + s)) * 1000;
}
const day = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(new Date());

async function count(slot: number, model: string, what: 'ok' | 'limited' | 'failed', extra: any = {}) {
  const id = `${day()}|${slot}|${model}`;
  const row = (await collection('usage').findOne({ _id: id })) || {};
  await collection('usage').updateOne(
    { _id: id },
    { $set: { day: day(), slot, model, [what]: (row[what] || 0) + 1, tokens: (row.tokens || 0) + (extra.tokens || 0), ...(extra.limit ? { limit: extra.limit } : {}) } },
    { upsert: true }
  );
}

export async function usageToday(): Promise<any[]> {
  const rows = await collection('usage').find({ day: day() }).toArray();
  return rows.map((r: any) => ({ ...r, limit: r.limit || DEFAULT_LIMITS[r.model] }));
}

let lastAllOut = 0;

/**
 * Every Gemini call goes through here. It walks the models in order and, for each, every usable key,
 * so the big allowance on every key is used before the small one.
 */
export async function generate(request: any, models = [config.brainModel, config.fallbackModel]): Promise<any> {
  const all = await slots();
  const first = await preferred();
  all.sort((a, b) => (a.id === first ? -1 : b.id === first ? 1 : a.id - b.id));
  let lastError: any;

  for (const model of models) {
    for (const slot of all) {
      if (slot.status === 'invalid' || (slot.blocked[field(model)] || 0) > Date.now()) continue;
      try {
        const response = await clientFor(slot).models.generateContent({ ...request, model });
        await count(slot.id, model, 'ok', { tokens: response.usageMetadata?.totalTokenCount });
        return response;
      } catch (err: any) {
        lastError = err;
        const message = String(err?.message || err);
        console.error(`Model ${model} on ${name(slot.id)} failed:`, err?.status || '', message.slice(0, 300));
        if (err?.status === 429) {
          const daily = /PerDay/i.test(message);
          const limit = Number(message.match(/limit: (\d+)/)?.[1]) || undefined;
          slot.blocked[field(model)] = daily ? nextReset() : Date.now() + 60000;
          await save(slot.id, { blocked: slot.blocked });
          await count(slot.id, model, 'limited', daily ? { limit } : {});
          continue; // next key
        }
        await count(slot.id, model, 'failed');
        if ([401, 403].includes(err?.status) || /API.?key.{0,20}(not valid|invalid|expired)/i.test(message)) {
          slot.status = 'invalid';
          await save(slot.id, { status: 'invalid', note: message.slice(0, 120), checked: new Date() });
          await notify(`Key in ${name(slot.id)} was rejected, I've moved on to the others.`);
          continue;
        }
        break; // the model itself is struggling: try the next model
      }
    }
  }

  const limited = !lastError || lastError.status === 429;
  if (limited && Date.now() - lastAllOut > 3600000) {
    lastAllOut = Date.now();
    await notify('Every key I have is at its limit. Add one with \\addkey, or wait for the reset.');
  }
  throw lastError || Object.assign(new Error('No usable key right now'), { status: 429 });
}
