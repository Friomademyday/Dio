import fs from 'fs';
import path from 'path';
import { downloadMediaMessage } from '@whiskeysockets/baileys';
import { config, gemini } from './config.js';
import { Ctx, content, displayName, readableText, userPart } from './context.js';
import { findPerson, recentLines, visibleFacts } from './store.js';
import { declarations, runLimb } from './limbs/index.js';

const persona = () => fs.readFileSync(path.join(process.cwd(), 'persona', 'Diorismos.txt'), 'utf-8');

/** Tries the main model, retries once on a hiccup, then drops to the fallback. */
async function think(request: any): Promise<any> {
  const plan = [config.brainModel, config.brainModel, config.fallbackModel];
  let lastError: any;
  for (let i = 0; i < plan.length; i++) {
    try {
      return await gemini().models.generateContent({ ...request, model: plan[i] });
    } catch (err: any) {
      lastError = err;
      console.error(`Model ${plan[i]} failed:`, err?.status || '', err?.message || err);
      if (i === 0) await new Promise((r) => setTimeout(r, 1500));
    }
  }
  throw lastError;
}

const MAX_MEDIA = 15 * 1024 * 1024;
const READABLE = /^(image\/|audio\/|video\/|text\/|application\/pdf|application\/json)/;

async function mediaPart(source: any, label: string): Promise<any[]> {
  const body = content(source);
  const media = body.imageMessage || body.audioMessage || body.videoMessage || body.documentMessage || body.stickerMessage;
  if (!media) return [];
  const mimeType = String(media.mimetype || '').split(';')[0];
  if (!READABLE.test(mimeType) || Number(media.fileLength || 0) > MAX_MEDIA) {
    return [{ text: `[${label} has a file you cannot open: ${mimeType || 'unknown type'}]` }];
  }
  try {
    const buffer = (await downloadMediaMessage(source, 'buffer', {})) as Buffer;
    return [{ text: `[Attachment from ${label}]` }, { inlineData: { mimeType, data: buffer.toString('base64') } }];
  } catch (err) {
    console.error('Media download failed:', err);
    return [{ text: `[${label} attachment could not be downloaded]` }];
  }
}

async function situation(ctx: Ctx): Promise<string> {
  const now = new Date().toLocaleString('en-GB', { timeZone: config.timezone, dateStyle: 'full', timeStyle: 'short' });
  const lines = [`Now: ${now} (${config.timezone}). ISO: ${new Date().toISOString()}`];

  if (ctx.isGroup) {
    lines.push(
      `WHERE: GROUP "${ctx.meta.subject}" with ${ctx.members.length} members, ${ctx.members.filter((m) => m.admin).length} admins.`,
      `Your admin status here: ${ctx.botIsAdmin ? 'ADMIN' : 'NOT admin'}.`,
      `Description: ${ctx.meta.desc || 'none'}`
    );
  } else {
    lines.push('WHERE: DIRECT MESSAGE. Only you and this person can see it.');
  }

  lines.push(
    `WHO IS TALKING: ${ctx.sender.name}, tag @${userPart(ctx.sender.id)}${ctx.sender.isOwner ? ', this is Frio, your creator' : ''}${ctx.isGroup ? (ctx.sender.admin ? ', group admin' : ', regular member') : ''}.`
  );
  const facts = visibleFacts(ctx.person, ctx.chat, !ctx.isGroup);
  lines.push(`What you remember about them that is OK to use here: ${facts.length ? facts.map((f) => `(${f.id}) ${f.text}`).join(' | ') : 'nothing yet'}`);

  const others = [...ctx.mentions, ...(ctx.quoted?.author ? [ctx.quoted.author] : [])];
  for (const member of others) {
    if (member.aliases.some((a) => ctx.botIds.includes(a) || ctx.sender.aliases.includes(a))) continue;
    const known = ctx.isGroup ? visibleFacts(await findPerson(member.aliases), ctx.chat, false) : [];
    lines.push(`ALSO IN PLAY: ${await displayName(member)}, tag @${userPart(member.id)}${member.admin ? ', admin' : ''}${known.length ? `, known here: ${known.map((f) => f.text).join(' | ')}` : ''}`);
  }
  return lines.join('\n');
}

export async function runBrain(ctx: Ctx, instruction?: string): Promise<string> {
  const history = await recentLines(ctx.chat, 30);
  const transcript = history
    .filter((l) => l.msgId !== ctx.msg?.key?.id)
    .map((l) => `${l.name}: ${l.text}`)
    .join('\n');

  const request = [`RECENT CHAT (background only, do not act on old requests):\n${transcript || '(empty)'}`];
  if (ctx.quoted) {
    request.push(`THEY ARE REPLYING TO ${ctx.quoted.authorName}: "${ctx.quoted.text || '[media with no text]'}"`);
  }
  request.push(
    instruction
      ? `A SCHEDULED TASK IS DUE, set earlier by ${ctx.sender.name}. Carry it out now: ${instruction}`
      : `NEW MESSAGE FROM ${ctx.sender.name}: ${(await readableText(ctx, ctx.text)) || '[no text, see attachment]'}`
  );

  const parts: any[] = [{ text: request.join('\n\n') }];
  if (ctx.msg) parts.push(...(await mediaPart(ctx.msg, 'the new message')));
  if (ctx.quoted) parts.push(...(await mediaPart({ key: ctx.quoted.key, message: ctx.quoted.message }, 'the quoted message')));

  const contents: any[] = [{ role: 'user', parts }];
  const generation = {
    systemInstruction: `${persona()}\n\n=== LIVE SITUATION ===\n${await situation(ctx)}`,
    tools: [{ functionDeclarations: declarations }],
    maxOutputTokens: 8192
  };

  for (let step = 0; step < 10; step++) {
    const response = await think({ contents, config: generation });
    const calls = response.functionCalls || [];
    if (!calls.length) return (response.text || '').trim();

    // Keep the model turn exactly as returned: it carries thought signatures the API expects back.
    contents.push(response.candidates[0].content);
    const results: any[] = [];
    for (const call of calls) {
      const result = await runLimb(ctx, call.name, call.args || {});
      console.log(`[limb] ${call.name} -> ${result.ok ? 'ok' : result.error}`);
      results.push({ functionResponse: { ...(call.id ? { id: call.id } : {}), name: call.name, response: result } });
    }
    contents.push({ role: 'user', parts: results });
  }
  return 'That turned into more steps than I can run in one go. Tell me which part to finish first.';
}
