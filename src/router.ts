import { config } from './config.js';
import { Ctx, buildContext, content, displayName, forgetGroup, groupInfo, isSelf, loadGroup, memberFor, textOf, toMember, userPart } from './context.js';
import { runBrain } from './brain.js';
import { errandFor, heardBack } from './limbs/memory.js';
import { claim, collection, getSettings, logLine } from './store.js';
import { applyFont, plain, render } from './text.js';

const PLACEHOLDER = '_𝖣𝗂𝗈𝗋𝗂𝗌𝗆izing..._';
const WHATSAPP_LINK = /(chat\.whatsapp\.com\/[A-Za-z0-9]{15,}|whatsapp\.com\/channel\/[A-Za-z0-9]{15,})/i;
const ANY_LINK = /(https?:\/\/|www\.)\S+|chat\.whatsapp\.com\/\S+|wa\.me\/\S+/i;

const seen = new Set<string>();
/** Shows in the logs which copy of the app handled what. */
const INSTANCE = Math.random().toString(36).slice(2, 6);
const queues = new Map<string, Promise<void>>();

/** One chat is handled in order; different chats run side by side. */
function enqueue(chat: string, job: () => Promise<void>): void {
  const next = (queues.get(chat) || Promise.resolve())
    .then(job)
    .catch((err) => console.error('Message handling failed:', err))
    .finally(() => { if (queues.get(chat) === next) queues.delete(chat); });
  queues.set(chat, next);
}

const minutes = (time: string) => {
  const [h, m] = time.split(':').map(Number);
  return h * 60 + (m || 0);
};

/** Says whether it is quiet hours, how far into them we are, and which night this is. */
export function quiet(now = new Date()): { on: boolean; since: number; night: string } {
  const off = { on: false, since: 0, night: '' };
  if (!/^\d{1,2}(:\d\d)?$/.test(config.quietStart)) return off;
  const timeZone = config.quietTimezone;
  const clock = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now);
  const [start, end, at] = [minutes(config.quietStart), minutes(config.quietEnd), minutes(clock)];
  const length = (end - start + 1440) % 1440;
  const since = (at - start + 1440) % 1440;
  if (since >= length) return off;
  const night = new Intl.DateTimeFormat('en-CA', { timeZone }).format(new Date(now.getTime() - since * 60000));
  return { on: true, since, night };
}

/** Fixed text, no model involved, and at most once per chat per night. */
async function quietNotice(sock: any, chat: string, night: string, options: any = {}): Promise<void> {
  if (!(await claim(`quiet|${chat}|${night}`))) return;
  const zone = config.quietTimezone === 'Africa/Maputo' ? 'CAT' : config.quietTimezone;
  const text = `Scheduled maintenance from ${config.quietStart} to ${config.quietEnd} (${zone}). I'll be back at ${config.quietEnd}.`;
  await sock.sendMessage(chat, { text: render(text) }, options);
}

/** As the window opens, tell the chats she was just talking in. */
export async function announceQuiet(sock: any, now = new Date()): Promise<void> {
  const q = quiet(now);
  if (!q.on || q.since > 5) return;
  const self = `${userPart(sock.user?.id)}@s.whatsapp.net`;
  const since = new Date(now.getTime() - (q.since + 30) * 60000);
  const chats: string[] = await collection('messages').distinct('chat', { sender: self, at: { $gte: since } });
  for (const chat of chats) await quietNotice(sock, chat, q.night);
}

const FILLER = /^(lo+l|lma+o+|ok(ay)?|k|y(es|eah|h|up)?|no+|nah|true|fr|facts|damn|bro|(ha){2,}h?|wow|nice|cool|bet|xd|w|l)$/i;
const lastReply = new Map<string, number>();
const groupReplies = new Map<string, number[]>();

/** Decides which messages are worth a model call. Plain code, so deciding costs nothing. */
function worthAnswering(ctx: Ctx): boolean {
  if (!ctx.isGroup || ctx.sender.isOwner || ctx.sender.admin) return true;

  const spoken = plain(ctx.text).toLowerCase();
  const calledOut =
    ctx.mentions.some((m) => isSelf(ctx, m)) || config.botNames.some((name) => spoken.includes(name));
  const words = spoken.replace(/@\d+/g, '').replace(/[^\p{L}\p{N}?\s]/gu, '').trim();
  // Stickers, emoji and one-word reactions aimed at her get left alone
  if (!calledOut && (!words || FILLER.test(words))) return false;
  // A reply that neither calls her nor asks anything is answered about half the time
  if (!calledOut && !words.includes('?') && Math.random() < 0.5) return false;

  const now = Date.now();
  const person = `${ctx.chat}|${ctx.sender.id}`;
  if (now - (lastReply.get(person) || 0) < config.memberCooldown * 1000) return false;
  const recent = (groupReplies.get(ctx.chat) || []).filter((at) => now - at < 600000);
  if (recent.length >= config.memberBudget) return false;

  lastReply.set(person, now);
  groupReplies.set(ctx.chat, [...recent, now]);
  return true;
}

/** Turns @numbers in a reply into real, tappable mentions. */
function mentionsIn(ctx: Ctx, text: string): string[] {
  const tags = [...text.matchAll(/@(\d{6,})/g)].map((m) => m[1]);
  const people = ctx.isGroup ? ctx.members : [ctx.sender];
  return tags
    .map((tag) => people.find((m) => m.aliases.some((a) => userPart(a) === tag))?.id)
    .filter(Boolean) as string[];
}

async function remember(ctx: Ctx, msgId: string, sender: string, name: string, text: string): Promise<void> {
  if (text) await logLine({ chat: ctx.chat, msgId, sender, name, text: plain(text).slice(0, 1000), at: new Date() });
}

/** The note kept in chat memory, so a finished request is never mistaken for a pending one. */
function record(ctx: Ctx, reply: string): string {
  const request = plain(ctx.text || '[media]').slice(0, 80);
  const actions: string[] = (ctx as any).actions || [];
  return `(answered ${ctx.sender.name}'s "${request}"${actions.length ? `, done: ${actions.join(', ')}` : ''}) ${reply}`.trim();
}

async function respond(ctx: Ctx, instruction?: string): Promise<void> {
  const { sock, chat } = ctx;
  const quoted = ctx.msg ? { quoted: ctx.msg } : {};
  let placeholder: any;
  let typing: any;
  try {
    if (ctx.msg) {
      await sock.readMessages([ctx.msg.key]);
      // Groups get the "typing..." indicator, which can never pile up as messages
      if (!ctx.isGroup) placeholder = await sock.sendMessage(chat, { text: PLACEHOLDER }, quoted);
      else {
        const show = () => sock.sendPresenceUpdate('composing', chat).catch(() => undefined);
        await show();
        typing = setInterval(show, 8000);
      }
    }
    let reply = await runBrain(ctx, instruction);
    if (/^\[?silent\]?$/i.test(reply)) reply = '';

    if (!reply) {
      if (!ctx.delivered) reply = 'Done.';
      else {
        if (placeholder) await sock.sendMessage(chat, { delete: placeholder.key });
        await remember(ctx, `bot-${Date.now()}`, ctx.botIds[0], 'Diorismos', record(ctx, ''));
        return;
      }
    }

    const text = render(reply);
    const mentions = mentionsIn(ctx, text);
    // An edited message cannot notify people, and media sent meanwhile should come first.
    if (placeholder && !mentions.length && !ctx.delivered) {
      await sock.sendMessage(chat, { text, edit: placeholder.key });
    } else {
      if (placeholder) await sock.sendMessage(chat, { delete: placeholder.key });
      await sock.sendMessage(chat, { text, mentions }, quoted);
    }
    await remember(ctx, `bot-${Date.now()}`, ctx.botIds[0], 'Diorismos', record(ctx, reply));
  } catch (err) {
    console.error('Respond failed:', err);
    const limited = (err as any)?.status === 429;
    // Only Frio is told about limits. Everyone else just gets silence.
    if (limited && !ctx.sender.isOwner) {
      if (placeholder) await sock.sendMessage(chat, { delete: placeholder.key });
      return;
    }
    const text = applyFont(
      limited
        ? 'I\'ve hit my limit for the moment. Try me again in a bit.'
        : 'Something broke on my side while doing that. Give it a moment and send it again.'
    );
    if (placeholder) await sock.sendMessage(chat, { text, edit: placeholder.key });
  } finally {
    if (typing) {
      clearInterval(typing);
      await sock.sendPresenceUpdate('paused', chat).catch(() => undefined);
    }
  }
}

async function handle(sock: any, msg: any): Promise<void> {
  const ctx = await buildContext(sock, msg);
  if (!ctx) return;

  if (ctx.isGroup && ctx.botIsAdmin && !ctx.sender.admin && !ctx.sender.isOwner) {
    const { antilink } = await getSettings(ctx.chat);
    const pattern = antilink === 'all' ? ANY_LINK : antilink === 'whatsapp' ? WHATSAPP_LINK : null;
    if (pattern?.test(ctx.text)) {
      await sock.sendMessage(ctx.chat, { delete: msg.key });
      return;
    }
  }

  const body = content(msg);
  const attachment = ['image', 'video', 'audio', 'sticker', 'document'].find((k) => body[`${k}Message`]);
  await remember(ctx, msg.key.id, ctx.sender.id, ctx.sender.name, [attachment ? `[${attachment}]` : '', ctx.text].join(' ').trim());

  if (!ctx.addressed) return;
  const errand = await errandFor(ctx);
  if (errand) await heardBack(errand);
  if (!ctx.isGroup && config.dmMode === 'owner' && !ctx.sender.isOwner && !errand) return;
  if (!ctx.text && !attachment) return;

  const q = quiet();
  if (q.on) return quietNotice(sock, ctx.chat, q.night, { quoted: msg });
  if (!worthAnswering(ctx)) return;

  await respond(ctx);
}

async function welcome(sock: any, event: any): Promise<void> {
  forgetGroup(event.id);
  if (event.action !== 'add' && event.action !== 'remove') return;
  const settings = await getSettings(event.id);
  const template = event.action === 'add' ? settings.welcome : settings.goodbye;
  if (!template) return;
  const meta = await groupInfo(sock, event.id);
  for (const raw of event.participants) {
    const member = toMember(typeof raw === 'string' ? { id: raw } : raw);
    const text = template.replace(/\{name\}/g, `@${userPart(member.id)}`).replace(/\{group\}/g, meta.subject);
    await sock.sendMessage(event.id, { text: render(text), mentions: [member.id] });
  }
}

/** Runs reminders and delayed actions. Permissions are checked again at the moment they run. */
export async function runDueJobs(sock: any): Promise<void> {
  const jobs = await collection('jobs').find({ runAt: { $lte: new Date() } }).limit(10).toArray();
  for (const job of jobs) {
    if (job.repeat === 'none') await collection('jobs').deleteOne({ _id: job._id });
    else {
      const step = (job.repeat === 'daily' ? 1 : 7) * 86400000;
      let next = job.runAt.getTime();
      while (next <= Date.now()) next += step;
      await collection('jobs').updateOne({ _id: job._id }, { $set: { runAt: new Date(next) } });
    }

    enqueue(job.chat, async () => {
      const isGroup = job.chat.endsWith('@g.us');
      const ctx: Ctx = {
        sock, chat: job.chat, isGroup, text: '', sender: job.sender,
        botIds: [sock.user?.id, sock.user?.lid].filter(Boolean).map((j: string) => `${userPart(j)}@${j.split('@')[1]}`),
        botIsAdmin: false, members: [], mentions: [], person: null, addressed: true, delivered: false
      };
      await loadGroup(ctx);
      if (isGroup) {
        const current = ctx.members.find((m) => m.aliases.some((a) => job.sender.aliases.includes(a)));
        ctx.sender = { ...job.sender, admin: Boolean(current?.admin) };
      }
      await respond(ctx, job.instruction);
    });
  }
}

export function attach(sock: any): void {
  sock.ev.on('messages.upsert', ({ messages, type }: any) => {
    if (type !== 'notify') return;
    for (const msg of messages) {
      const chat = msg.key?.remoteJid;
      if (!chat || !msg.message || msg.key.fromMe) continue;
      const id = `${chat}|${msg.key.id}`;
      // The timestamp can arrive as a number or as a 64-bit object
      const stamp: any = msg.messageTimestamp;
      const sentAt = Number(stamp?.toNumber ? stamp.toNumber() : stamp);
      if (seen.has(id) || !sentAt || Date.now() / 1000 - sentAt > 180) continue;
      seen.add(id);
      if (seen.size > 2000) seen.delete(seen.values().next().value as string);
      enqueue(chat, async () => {
        if (!(await claim(id))) return console.log(`[${INSTANCE}] ${msg.key.id} already handled, skipped`);
        console.log(`[${INSTANCE}] handling ${msg.key.id}`);
        await handle(sock, msg);
      });
    }
  });

  sock.ev.on('group-participants.update', (event: any) => enqueue(event.id, () => welcome(sock, event)));
  sock.ev.on('groups.update', (updates: any[]) => updates.forEach((u) => forgetGroup(u.id)));

  if (config.rejectCalls) {
    sock.ev.on('call', async (calls: any[]) => {
      for (const call of calls) {
        if (call.status !== 'offer' || call.isGroup) continue;
        await sock.rejectCall(call.id, call.from);
        await sock.sendMessage(call.from, { text: render('I can\'t pick calls. Text me or drop a voice note.') });
      }
    });
  }
}
