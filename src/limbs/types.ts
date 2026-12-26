import { downloadMediaMessage } from '@whiskeysockets/baileys';
import { Ctx, content } from '../context.js';

export type Who = 'anyone' | 'admin' | 'owner';
export interface Result { ok: boolean; error?: string; [key: string]: any; }

export interface Limb {
  name: string;
  description: string;
  params: Record<string, any>;
  required?: string[];
  group?: boolean;
  who?: Who | ((args: any, ctx: Ctx) => Who);
  botAdmin?: boolean | ((args: any, ctx: Ctx) => boolean);
  /** Return a description of the damage when the action needs a yes first. */
  risk?: (ctx: Ctx, args: any) => Promise<string | null>;
  run: (ctx: Ctx, args: any) => Promise<Result>;
}

export const fail = (error: string): Result => ({ ok: false, error });
export const str = (description?: string) => ({ type: 'string', ...(description ? { description } : {}) });
export const pick = (...values: string[]) => ({ type: 'string', enum: values });
export const list = (description?: string) => ({ type: 'array', items: { type: 'string' }, ...(description ? { description } : {}) });
export const TARGETS = list('People: "quoted" (author of the replied message), "me", an @number from the chat, a phone number, or a name.');

export const quotedIf = (ctx: Ctx) => (ctx.msg ? { quoted: ctx.msg } : {});

export async function send(ctx: Ctx, payload: any, options: any = quotedIf(ctx)): Promise<any> {
  const sent = await ctx.sock.sendMessage(ctx.chat, payload, options);
  ctx.delivered = true;
  return sent;
}

export interface Media { buffer: Buffer; mimetype: string; kind: 'image' | 'video' | 'audio' | 'sticker' | 'document'; }

/** Looks for a file on the new message first, then on the message being replied to. */
export async function findMedia(ctx: Ctx, kinds: Media['kind'][]): Promise<Media | null> {
  const sources = [ctx.msg, ctx.quoted ? { key: ctx.quoted.key, message: ctx.quoted.message } : null].filter(Boolean);
  for (const source of sources) {
    const body = content(source);
    for (const kind of kinds) {
      const media = body[`${kind}Message`];
      if (!media) continue;
      const buffer = (await downloadMediaMessage(source, 'buffer', {})) as Buffer;
      return { buffer, mimetype: media.mimetype || '', kind };
    }
  }
  return null;
}
