import { jidNormalizedUser, normalizeMessageContent } from '@whiskeysockets/baileys';
import { config } from './config.js';
import { Person, collection, findPerson, touchPerson } from './store.js';
import { plain } from './text.js';

export interface Member { id: string; aliases: string[]; phone: string; admin: boolean; }
export interface Quoted { key: any; message: any; author: Member | null; authorName: string; text: string; fromMe: boolean; }

export interface Ctx {
  sock: any;
  msg?: any;
  chat: string;
  isGroup: boolean;
  text: string;
  sender: Member & { name: string; isOwner: boolean };
  botIds: string[];
  botIsAdmin: boolean;
  meta?: any;
  members: Member[];
  mentions: Member[];
  quoted?: Quoted;
  person: Person | null;
  addressed: boolean;
  delivered: boolean;
  lastImage?: Buffer;
}

export const userPart = (jid = '') => jid.split('@')[0].split(':')[0];
const clean = (jid: string) => (jid ? jidNormalizedUser(jid) : '');
const unique = (list: any[]) => [...new Set(list.filter(Boolean).map((j: string) => clean(j)).filter(Boolean))] as string[];
const phoneOf = (ids: string[]) => userPart(ids.find((j) => j.endsWith('@s.whatsapp.net')) || '');

/** WhatsApp now identifies people by phone JID and by a private LID. We keep every form we see. */
export function toMember(raw: any): Member {
  const phoneJid = raw.phoneNumber && !String(raw.phoneNumber).includes('@') ? `${raw.phoneNumber}@s.whatsapp.net` : raw.phoneNumber;
  const aliases = unique([raw.id, raw.lid, raw.jid, phoneJid]);
  return { id: clean(raw.id), aliases, phone: phoneOf(aliases), admin: Boolean(raw.admin) };
}

const metaCache = new Map<string, { at: number; meta: any }>();
export const forgetGroup = (chat: string) => metaCache.delete(chat);

export async function groupInfo(sock: any, chat: string): Promise<any> {
  const hit = metaCache.get(chat);
  if (hit && Date.now() - hit.at < 60000) return hit.meta;
  const meta = await sock.groupMetadata(chat);
  metaCache.set(chat, { at: Date.now(), meta });
  return meta;
}

export const content = (msg: any): any => normalizeMessageContent(msg?.message) || {};

export function contextInfoOf(body: any): any {
  for (const value of Object.values(body) as any[]) {
    if (value?.contextInfo) return value.contextInfo;
  }
  return undefined;
}

export function textOf(body: any): string {
  return (
    body.conversation ||
    body.extendedTextMessage?.text ||
    body.imageMessage?.caption ||
    body.videoMessage?.caption ||
    body.documentMessage?.caption ||
    body.pollCreationMessage?.name ||
    body.pollCreationMessageV3?.name ||
    ''
  );
}

export function memberFor(members: Member[], jid: string): Member | null {
  if (!jid) return null;
  const target = clean(jid);
  return (
    members.find((m) => m.aliases.includes(target)) ||
    { id: target, aliases: [target], phone: phoneOf([target]), admin: false }
  );
}

export const isSelf = (ctx: Ctx, member: Member) => member.aliases.some((a) => ctx.botIds.includes(a));
export const isOwnerMember = (member: Member) => Boolean(config.ownerNumber) && member.phone === config.ownerNumber;

export async function displayName(member: Member): Promise<string> {
  const person = await findPerson(member.aliases);
  return person?.nickname || person?.name || (member.phone ? `+${member.phone}` : 'unknown member');
}

export async function loadGroup(ctx: Ctx): Promise<void> {
  if (!ctx.isGroup) return;
  ctx.meta = await groupInfo(ctx.sock, ctx.chat);
  ctx.members = ctx.meta.participants.map(toMember);
  ctx.botIsAdmin = ctx.members.some((m) => m.admin && isSelf(ctx, m));
}

export async function buildContext(sock: any, msg: any): Promise<Ctx | null> {
  const chat: string = msg.key.remoteJid;
  if (!chat || chat === 'status@broadcast' || chat.endsWith('@newsletter') || chat.endsWith('@broadcast')) return null;

  const isGroup = chat.endsWith('@g.us');
  const body = content(msg);
  if (body.protocolMessage || body.reactionMessage || body.pollUpdateMessage) return null;

  const key = msg.key;
  const senderIds = unique(
    isGroup
      ? [key.participant, key.participantPn, key.participantAlt, key.participantLid]
      : [key.remoteJid, key.senderPn, key.remoteJidAlt, key.senderLid]
  );
  if (!senderIds.length) return null;

  const ctx: Ctx = {
    sock,
    msg,
    chat,
    isGroup,
    text: textOf(body),
    sender: { id: senderIds[0], aliases: senderIds, phone: phoneOf(senderIds), admin: false, name: msg.pushName || '', isOwner: false },
    botIds: unique([sock.user?.id, sock.user?.lid]),
    botIsAdmin: false,
    members: [],
    mentions: [],
    person: null,
    addressed: !isGroup,
    delivered: false
  };

  await loadGroup(ctx);

  if (isGroup) {
    const found = ctx.members.find((m) => m.aliases.some((a) => senderIds.includes(a)));
    if (found) {
      const aliases = unique([...found.aliases, ...senderIds]);
      ctx.sender = { ...ctx.sender, id: found.id, aliases, phone: phoneOf(aliases), admin: found.admin };
    }
  }
  ctx.person = await touchPerson(ctx.sender.aliases, ctx.sender.name, ctx.sender.phone);
  ctx.sender.phone ||= ctx.person.phone || '';
  ctx.sender.isOwner = isOwnerMember(ctx.sender);
  ctx.sender.name = ctx.person.nickname || ctx.sender.name || (ctx.sender.phone ? `+${ctx.sender.phone}` : 'this person');

  const info = contextInfoOf(body);
  ctx.mentions = (info?.mentionedJid || []).map((j: string) => memberFor(ctx.members, j)).filter(Boolean) as Member[];

  if (info?.quotedMessage) {
    const quotedBody: any = normalizeMessageContent(info.quotedMessage) || {};
    const participant = info.participant || (isGroup ? '' : chat);
    const author = memberFor(ctx.members, participant);
    const fromMe = Boolean(author && isSelf(ctx, author));
    ctx.quoted = {
      key: { remoteJid: chat, id: info.stanzaId, fromMe, ...(isGroup ? { participant } : {}) },
      message: info.quotedMessage,
      author,
      authorName: fromMe ? 'Diorismos' : author ? await displayName(author) : 'unknown',
      text: textOf(quotedBody),
      fromMe
    };
  }

  const spoken = plain(ctx.text).toLowerCase();
  ctx.addressed =
    !isGroup ||
    ctx.mentions.some((m) => isSelf(ctx, m)) ||
    Boolean(ctx.quoted?.fromMe) ||
    config.botNames.some((name) => new RegExp(`(^|[^a-z])${name}([^a-z]|$)`).test(spoken));

  return ctx;
}

/** Replaces raw @numbers with names so the brain knows exactly who was tagged. */
export async function readableText(ctx: Ctx, text: string): Promise<string> {
  let out = text;
  for (const member of ctx.mentions) {
    const label = isSelf(ctx, member) ? 'Diorismos (you)' : await displayName(member);
    for (const alias of member.aliases) {
      const tag = userPart(alias);
      out = out.split(`@${tag}`).join(`@${tag}[${label}]`);
    }
  }
  return plain(out);
}

/** Turns "quoted", "me", "@1234", a phone number or a name into real members of this chat. */
export async function resolveTargets(ctx: Ctx, targets: string[] = []): Promise<Member[]> {
  const found: Member[] = [];
  const add = (member?: Member | null) => {
    if (member && !found.some((f) => f.id === member.id)) found.push(member);
  };
  const pool = ctx.isGroup ? ctx.members : [ctx.sender];

  for (const raw of targets) {
    const value = plain(String(raw)).replace(/\[.*\]/, '').trim();
    const lower = value.toLowerCase().replace(/^@/, '');
    if (lower === 'quoted') { add(ctx.quoted?.author); continue; }
    if (lower === 'me') { add(ctx.sender); continue; }

    const number = lower.replace(/[^\d]/g, '');
    const tagged = pool.find((m) => m.aliases.some((a) => userPart(a) === number));
    if (tagged) { add(tagged); continue; }
    if (number.length >= 7) {
      const match = pool.find((m) => m.phone === number || m.aliases.some((a) => userPart(a) === number));
      add(match || (lower.startsWith('+') || !ctx.isGroup ? memberFor([], `${number}@s.whatsapp.net`) : null));
      continue;
    }

    const people = await collection('users').find({ aliases: { $in: pool.flatMap((m) => m.aliases) } }).toArray();
    const hits = people.filter((p: any) => [p.nickname, p.name].some((n) => n && plain(n).toLowerCase().includes(lower)));
    if (hits.length === 1) add(pool.find((m) => m.aliases.some((a) => hits[0].aliases.includes(a))));
  }
  return found;
}
