import { config } from './config.js';
import { Ctx } from './context.js';
import { status } from './connection.js';
import { SLOTS, addKey, checkKeys, mask, name, preferred, prefer, removeKey, nextReset, slots, usageToday } from './keys.js';
import { collection } from './store.js';

/* Owner commands. Plain code: no Gemini, no other API, and they work during quiet hours. */

const started = Date.now();
const errors: string[] = [];
const rawError = console.error.bind(console);
console.error = (...args: any[]) => {
  const line = args.map((a) => (a instanceof Error ? a.message : typeof a === 'string' ? a : '')).join(' ').replace(/AIza[\w-]{20,}/g, '[key]');
  errors.push(`${new Date().toLocaleTimeString('en-GB', { timeZone: config.timezone })} ${line.slice(0, 160)}`);
  if (errors.length > 15) errors.shift();
  rawError(...args);
};

const since = (ms: number) => {
  const m = Math.floor(ms / 60000);
  return m < 60 ? `${m}m` : m < 1440 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h`;
};
const clock = (t: number) => new Date(t).toLocaleTimeString('en-GB', { timeZone: config.timezone, hour: '2-digit', minute: '2-digit' });

const HELP = [
  '*Owner commands*',
  '\\ping  alive check',
  '\\health  status, memory, jobs',
  '\\keys  slots, state and today\'s usage',
  '\\addkey 1 YOURKEY  save to slot 1-10 (DM only)',
  '\\removekey 1',
  '\\use 1 | default | auto',
  '\\checkkeys  re-test every key',
  '\\errors  latest problems',
  '\\restart'
].join('\n');

async function keyReport(): Promise<string> {
  const usage = await usageToday();
  const first = await preferred();
  const lines = (await slots()).map((s) => {
    const mine = usage.filter((u) => u.slot === s.id);
    const models = [config.brainModel, config.fallbackModel].map((model) => {
      const u = mine.find((x) => x.model === model) || {};
      const until = s.blocked[model.replace(/\./g, '_')] || 0;
      const limit = u.limit || (model.includes('lite') ? 500 : 20);
      const left = until > Date.now() ? `at limit until ${clock(until)}` : `about ${Math.max(0, limit - (u.ok || 0))} of ${limit} left`;
      return `   ${model.replace('gemini-', '')}: ${u.ok || 0} used, ${left}`;
    });
    const state = s.status === 'ok' ? 'accepted' : s.status === 'invalid' ? `REJECTED (${s.note})` : 'not checked yet';
    return `${s.id === 0 ? 'default' : s.id} ${mask(s.key)} ${state}${s.id === first ? ' (preferred)' : ''}\n${models.join('\n')}`;
  });
  return `*Keys*\n${lines.join('\n')}\n\nDaily reset about ${clock(nextReset())}. Counts are only what I used myself; Google doesn't report what's left.`;
}

/** Returns the reply, or null when this was not a command. */
export async function runCommand(ctx: Ctx): Promise<string | null> {
  const [command = '', first = '', second = ''] = ctx.text.trim().split(/\s+/);
  if (!command.startsWith('\\')) return null;
  const word = command.slice(1).toLowerCase();
  const slot = Number(first);
  const validSlot = Number.isInteger(slot) && slot >= 1 && slot <= SLOTS;

  switch (word) {
    case 'ping':
      return `pong. Up ${since(Date.now() - started)}, WhatsApp ${status.connection}.`;
    case 'health': {
      const usable = (await slots()).filter((s) => s.status !== 'invalid');
      return [
        `Up ${since(Date.now() - started)}, WhatsApp ${status.connection}`,
        `Memory ${Math.round(process.memoryUsage().rss / 1048576)} MB`,
        `Usable keys: ${usable.length}`,
        `People remembered: ${await collection('users').countDocuments({})}`,
        `Reminders waiting: ${await collection('jobs').countDocuments({})}`,
        `Open errands: ${await collection('errands').countDocuments({ status: 'open' })}`,
        `Recent errors: ${errors.length}`
      ].join('\n');
    }
    case 'keys':
      return keyReport();
    case 'checkkeys':
      await checkKeys();
      return keyReport();
    case 'addkey': {
      if (ctx.isGroup) return 'Never post a key in a group. Delete that message, make a new key, and DM it to me.';
      if (!validSlot || second.length < 20) return `Use: \\addkey <1-${SLOTS}> <key>`;
      const result = await addKey(slot, second);
      if (result.status === 'invalid') return `Not saved, Google rejected it: ${result.note}`;
      const state = result.status === 'ok' ? 'saved and accepted' : `saved, but not confirmed yet (${result.note})`;
      return `Key ${mask(second)} ${state} in ${name(slot)}. Delete your message with the key in it. A key from the same Google project adds no extra allowance.`;
    }
    case 'removekey':
      if (!validSlot) return `Use: \\removekey <1-${SLOTS}>. The default key lives in Railway.`;
      await removeKey(slot);
      return `Slot ${slot} cleared.`;
    case 'use': {
      const chosen = first === 'auto' ? null : first === 'default' ? 0 : validSlot ? slot : undefined;
      if (chosen === undefined) return 'Use: \\use <1-10 | default | auto>';
      if (chosen !== null && !(await slots()).some((s) => s.id === chosen)) return 'That slot is empty.';
      await prefer(chosen);
      return chosen === null ? 'Back to automatic.' : `I'll use ${name(chosen)} first and switch only if it fails.`;
    }
    case 'errors':
      return errors.length ? errors.slice(-8).join('\n') : 'Nothing since I last started.';
    case 'restart':
      setTimeout(() => process.exit(1), 1500);
      return 'Restarting. Give me a minute, then \\ping.';
    default:
      return HELP;
  }
}
