import { Ctx } from '../context.js';
import { groupLimbs } from './group.js';
import { chatLimbs } from './chat.js';
import { mediaLimbs } from './media.js';
import { memoryLimbs } from './memory.js';
import { Limb, Result, fail } from './types.js';

const pending = new Map<string, { name: string; args: any; msgId: string; expires: number }>();
const pendingKey = (ctx: Ctx) => `${ctx.chat}|${ctx.sender.id}`;

const confirmLimb: Limb = {
  name: 'confirm_action',
  description: 'Run or cancel the risky action waiting for this person to say yes. Only call it after they answer in a NEW message.',
  params: { approve: { type: 'boolean' } },
  required: ['approve'],
  async run(ctx, { approve }) {
    const waiting = pending.get(pendingKey(ctx));
    if (!waiting || waiting.expires < Date.now()) return fail('Nothing is waiting for confirmation.');
    if (waiting.msgId === ctx.msg?.key?.id) return fail('They have not answered yet. Ask them first and stop.');
    pending.delete(pendingKey(ctx));
    if (!approve) return { ok: true, cancelled: true };
    return runLimb(ctx, waiting.name, waiting.args, true);
  }
};

const limbs: Limb[] = [...groupLimbs, ...chatLimbs, ...mediaLimbs, ...memoryLimbs, confirmLimb];
const registry = new Map(limbs.map((l) => [l.name, l]));

export const declarations = limbs.map((l) => ({
  name: l.name,
  description: l.description,
  parametersJsonSchema: { type: 'object', properties: l.params, ...(l.required ? { required: l.required } : {}) }
}));

/** The one gate every action passes through. */
export async function runLimb(ctx: Ctx, name: string, args: any, confirmed = false): Promise<Result> {
  const limb = registry.get(name);
  if (!limb) return fail(`There is no limb called ${name}.`);

  if (limb.group && !ctx.isGroup) return fail('This only works inside a group.');
  const who = typeof limb.who === 'function' ? limb.who(args, ctx) : limb.who;
  if (who === 'owner' && !ctx.sender.isOwner) return fail('Only Frio, the owner, can ask for this.');
  if (who === 'admin' && ctx.isGroup && !ctx.sender.admin && !ctx.sender.isOwner) {
    return fail('The person asking is not a group admin, so this is not allowed for them.');
  }
  const needsBotAdmin = typeof limb.botAdmin === 'function' ? limb.botAdmin(args, ctx) : limb.botAdmin;
  if (needsBotAdmin && ctx.isGroup && !ctx.botIsAdmin) {
    return fail('You are not an admin in this group. They need to make you admin first.');
  }

  try {
    if (!confirmed && limb.risk) {
      const summary = await limb.risk(ctx, args);
      if (summary) {
        pending.set(pendingKey(ctx), { name, args, msgId: ctx.msg?.key?.id || '', expires: Date.now() + 180000 });
        return { ok: false, error: 'needs_confirmation', ask_them: `Confirm before doing this: ${summary}` };
      }
    }
    return await limb.run(ctx, args);
  } catch (err: any) {
    console.error(`Limb ${name} crashed:`, err);
    return fail(`WhatsApp or the service refused: ${err?.message || 'unknown error'}`);
  }
}
