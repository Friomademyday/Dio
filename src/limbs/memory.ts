import { config } from '../config.js';
import { resolveTargets, Ctx, displayName } from '../context.js';
import { addFact, collection, findPerson, logLine, removeFact, setNickname, touchPerson } from '../store.js';
import { plain, render } from '../text.js';
import { Limb, fail, pick, str } from './types.js';

/** Who a memory is about. In a DM you can only write about the person you are talking to. */
async function subject(ctx: Ctx, about?: string) {
  if (!about || about === 'me' || !ctx.isGroup) return ctx.sender;
  return (await resolveTargets(ctx, [about]))[0] || null;
}

const ABOUT = str('Leave empty for the person talking. In groups: "quoted", an @number or a name.');

export const memoryLimbs: Limb[] = [
  {
    name: 'remember',
    description: 'Save something important and lasting about a person (name, work, preferences, key life events). Not small talk, never passwords or card numbers.',
    params: { fact: str('One short sentence'), about: ABOUT },
    required: ['fact'],
    async run(ctx, { fact, about }) {
      const person = await subject(ctx, about);
      if (!person) return fail('Not sure who that is about.');
      await addFact(person.aliases, fact, ctx.chat, !ctx.isGroup);
      return { ok: true, saved: true };
    }
  },
  {
    name: 'forget',
    description: 'Delete a memory about the person asking, by its id, or "all".',
    params: { factId: str() },
    required: ['factId'],
    async run(ctx, { factId }) {
      return { ok: await removeFact(ctx.sender.aliases, factId, ctx.chat, !ctx.isGroup) };
    }
  },
  {
    name: 'set_nickname',
    description: 'Save what someone wants to be called.',
    params: { nickname: str(), about: ABOUT },
    required: ['nickname'],
    who: (args) => (args.about && args.about !== 'me' ? 'admin' : 'anyone'),
    async run(ctx, { nickname, about }) {
      const person = await subject(ctx, about);
      if (!person) return fail('Not sure who that is.');
      await setNickname(person.aliases, nickname);
      return { ok: true, was: await displayName(person) };
    }
  },
  {
    name: 'schedule',
    description: 'Do something later: a reminder or any action you can do now. Give inMinutes, or at (ISO 8601 with timezone offset).',
    params: {
      instruction: str('Complete instruction to yourself, including what to say or do and who to tag'),
      inMinutes: { type: 'number' },
      at: str(),
      repeat: pick('none', 'daily', 'weekly')
    },
    required: ['instruction'],
    async run(ctx, { instruction, inMinutes, at, repeat = 'none' }) {
      const runAt = inMinutes ? new Date(Date.now() + inMinutes * 60000) : new Date(at);
      if (isNaN(runAt.getTime()) || runAt.getTime() < Date.now() - 60000) return fail('That time is missing or already passed.');
      if ((await collection('jobs').countDocuments({ 'sender.id': ctx.sender.id })) >= 20) return fail('They already have 20 scheduled tasks.');
      const id = Math.random().toString(36).slice(2, 8);
      await collection('jobs').insertOne({ _id: id, chat: ctx.chat, sender: ctx.sender, instruction, runAt, repeat });
      return { ok: true, id, runs_at: runAt.toISOString() };
    }
  },
  {
    name: 'scheduled_tasks',
    description: 'List or cancel scheduled tasks in this chat.',
    params: { action: pick('list', 'cancel'), id: str() },
    required: ['action'],
    async run(ctx, { action, id }) {
      const mine: any = { chat: ctx.chat };
      if (ctx.isGroup && !ctx.sender.admin && !ctx.sender.isOwner) mine['sender.id'] = ctx.sender.id;
      if (action === 'cancel') {
        const result = await collection('jobs').deleteOne({ ...mine, _id: id });
        return { ok: result.deletedCount === 1 };
      }
      const jobs = await collection('jobs').find(mine).sort({ runAt: 1 }).limit(20).toArray();
      return { ok: true, tasks: jobs.map((j: any) => ({ id: j._id, at: j.runAt, repeat: j.repeat, what: j.instruction })) };
    }
  }
];

/* Errands: the owner sends her to talk to someone, and she remembers why when they answer. */

const HOUR = 3600000;
const DAILY_LIMIT = 10;
const digits = (v: any) => String(v || '').replace(/\D/g, '');
const ownerJid = () => `${config.ownerNumber}@s.whatsapp.net`;

async function note(chat: string, text: string): Promise<void> {
  await logLine({ chat, msgId: `errand-${Date.now()}`, sender: 'diorismos', name: 'Diorismos', text: plain(text), at: new Date() });
}

/** Reports always go to the owner's private chat, whatever chat the errand started in. */
async function tellOwner(sock: any, errand: any, text: string): Promise<void> {
  const chat = errand?.reportTo || ownerJid();
  await sock.sendMessage(chat, { text: render(text) });
  await note(chat, `(errand with ${errand.name}) ${text}`);
}

/** The open errand for whoever is talking to her privately, if any. */
export async function errandFor(ctx: Ctx): Promise<any> {
  if (ctx.isGroup) return null;
  return collection('errands').findOne({ aliases: { $in: ctx.sender.aliases }, status: 'open' });
}

/** They answered, so no nudge is needed. */
export async function heardBack(errand: any): Promise<void> {
  await collection('errands').updateOne({ _id: errand._id }, { $set: { nudgeAt: null, replied: true } });
}

/** One gentle nudge when someone goes quiet, then she gives up and says so. */
export async function runDueErrands(sock: any): Promise<void> {
  const due = await collection('errands').find({ status: 'open', nudgeAt: { $lte: new Date() } }).limit(5).toArray();
  for (const errand of due) {
    // A null date also matches "less than or equal" in some stores
    if (!errand.nudgeAt) continue;
    if (!errand.nudged) {
      const text = 'Hey, just checking you saw my message.';
      await sock.sendMessage(errand.jid, { text: render(text) });
      await note(errand.jid, text);
      await collection('errands').updateOne({ _id: errand._id }, { $set: { nudged: true, nudgeAt: new Date(Date.now() + 12 * HOUR) } });
    } else {
      await collection('errands').updateOne({ _id: errand._id }, { $set: { status: 'no_reply', nudgeAt: null } });
      await tellOwner(sock, errand, `${errand.name} hasn't answered, even after a nudge. I've left it there.`);
    }
  }
}

/** A typed number, or someone she remembers by name. */
async function findTarget(ctx: Ctx, who: string): Promise<{ phone: string; name: string } | { problem: string }> {
  const typed = digits(who);
  if (typed.length >= 8 && !/[a-z]/i.test(who)) {
    const known = await findPerson([`${typed}@s.whatsapp.net`]);
    return { phone: typed, name: known?.nickname || known?.name || `+${typed}` };
  }
  const wanted = plain(who).toLowerCase().trim();
  const people = await collection('users').find({}).toArray();
  const hits = people.filter((p: any) => p.phone && [p.nickname, p.name].some((n) => n && plain(n).toLowerCase().includes(wanted)));
  if (hits.length === 1) return { phone: hits[0].phone, name: hits[0].nickname || hits[0].name };
  if (!hits.length) return { problem: `I don't have a number for anyone called ${who}. Ask for it.` };
  const options = hits.slice(0, 6).map((p: any) => `${p.nickname || p.name} (ending ${p.phone.slice(-4)}${ctx.isGroup ? '' : `, +${p.phone}`})`);
  return { problem: `More than one match, ask which: ${options.join('; ')}` };
}

export const errandLimbs: Limb[] = [
  {
    name: 'run_errand',
    description: 'Owner only. Privately message one person for Frio and follow the conversation until the goal is met.',
    params: {
      who: str('A name you remember, or a phone number with country code'),
      goal: str('What you must find out or get across, with every detail you will need later'),
      opening_message: str('The first text to them, in your own voice, saying you are Diorismos and that Frio asked you to reach out')
    },
    required: ['who', 'goal', 'opening_message'],
    who: 'owner',
    async run(ctx, { who, goal, opening_message }) {
      const target = await findTarget(ctx, String(who));
      if ('problem' in target) return fail(target.problem);
      const today = await collection('errands').countDocuments({ createdAt: { $gte: new Date(Date.now() - 24 * HOUR) } });
      if (today >= DAILY_LIMIT) return fail(`That is already ${DAILY_LIMIT} errands in a day. More risks the number being banned.`);

      const [hit] = (await ctx.sock.onWhatsApp(`${target.phone}@s.whatsapp.net`)) || [];
      if (!hit?.exists) return fail('That number is not on WhatsApp.');
      const aliases = [...new Set([hit.jid, `${target.phone}@s.whatsapp.net`])];
      const person: any = await touchPerson(aliases, '', target.phone);
      if (person.noErrands) return fail(`${target.name} asked not to be messaged.`);

      await ctx.sock.sendMessage(hit.jid, { text: render(opening_message) });
      await note(hit.jid, opening_message);
      // A newer errand to the same person replaces the old one
      await collection('errands').updateOne({ jid: hit.jid, status: 'open' }, { $set: { status: 'replaced' } });
      await collection('errands').insertOne({
        _id: Math.random().toString(36).slice(2, 8),
        jid: hit.jid,
        aliases: [...new Set([...aliases, ...(person.aliases || [])])],
        name: target.name,
        goal: String(goal).slice(0, 800),
        opening: String(opening_message).slice(0, 800),
        reportTo: ctx.isGroup ? ownerJid() : ctx.chat,
        status: 'open',
        createdAt: new Date(),
        nudgeAt: new Date(Date.now() + 6 * HOUR)
      });
      return { ok: true, sent_to: target.name };
    }
  },
  {
    name: 'errand_report',
    description: 'Only inside an errand chat. Send Frio an update or question. done=true when the goal is met, refused, or they want you to stop.',
    params: { message: str('What Frio needs to know'), done: { type: 'boolean' }, they_want_no_more_messages: { type: 'boolean' } },
    required: ['message', 'done'],
    async run(ctx, { message, done, they_want_no_more_messages }) {
      const errand = await errandFor(ctx);
      if (!errand) return fail('There is no errand in this chat.');
      await tellOwner(ctx.sock, errand, `About ${errand.name}: ${message}`);
      if (done || they_want_no_more_messages) {
        await collection('errands').updateOne({ _id: errand._id }, { $set: { status: 'done', nudgeAt: null } });
      }
      if (they_want_no_more_messages) {
        const person: any = await findPerson(ctx.sender.aliases);
        if (person) await collection('users').updateOne({ _id: person._id }, { $set: { noErrands: true } });
      }
      return { ok: true, frio_told: true };
    }
  },
  {
    name: 'manage_errands',
    description: 'Owner only. List or cancel errands.',
    params: { action: { type: 'string', enum: ['list', 'cancel'] }, id: str() },
    required: ['action'],
    who: 'owner',
    async run(ctx, { action, id }) {
      if (action === 'cancel') {
        await collection('errands').updateOne({ _id: id }, { $set: { status: 'cancelled', nudgeAt: null } });
        return { ok: true };
      }
      const rows = await collection('errands').find({}).sort({ createdAt: -1 }).limit(10).toArray();
      return { ok: true, errands: rows.map((e: any) => ({ id: e._id, with: ctx.isGroup ? 'someone' : e.name, status: e.status, goal: ctx.isGroup ? 'private' : e.goal })) };
    }
  }
];

memoryLimbs.push(...errandLimbs);
