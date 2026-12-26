import { resolveTargets, Ctx, displayName } from '../context.js';
import { addFact, collection, removeFact, setNickname } from '../store.js';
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
