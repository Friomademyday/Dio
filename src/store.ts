import { MongoClient, Db } from 'mongodb';
import { config } from './config.js';

let db: Db;

export async function connectStore(): Promise<void> {
  const client = new MongoClient(config.mongoUri);
  await client.connect();
  db = client.db();
  await db.collection('users').createIndex({ aliases: 1 });
  await db.collection('messages').createIndex({ chat: 1, at: -1 });
  await db.collection('messages').createIndex({ at: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 14 });
  await db.collection('jobs').createIndex({ runAt: 1 });
  await db.collection('handled').createIndex({ at: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 7 });
}

export const collection = (name: string): any => db.collection(name);

/** Claims a message so it is answered once, across restarts and even if two copies are running. */
export async function claim(id: string): Promise<boolean> {
  try {
    await db.collection('handled').insertOne({ _id: id as any, at: new Date() });
    return true;
  } catch (err: any) {
    if (err?.code === 11000) return false;
    throw err;
  }
}

/* ───────── People ───────── */

export interface Fact { id: string; text: string; chat: string; private: boolean; at: Date; }
export interface Person { _id: any; aliases: string[]; name?: string; nickname?: string; phone?: string; facts: Fact[]; lastSeen?: Date; }

export async function findPerson(ids: string[]): Promise<Person | null> {
  return collection('users').findOne({ aliases: { $in: ids } });
}

export async function touchPerson(ids: string[], name: string, phone: string): Promise<Person> {
  const existing = await findPerson(ids);
  const set: any = { lastSeen: new Date() };
  if (name) set.name = name;
  if (phone) set.phone = phone;
  if (existing) {
    await collection('users').updateOne({ _id: existing._id }, { $set: set, $addToSet: { aliases: { $each: ids } } });
    return { ...existing, ...set };
  }
  const person: any = { _id: ids[0], aliases: ids, facts: [], ...set };
  await collection('users').updateOne({ _id: ids[0] }, { $setOnInsert: person }, { upsert: true });
  return person;
}

export async function addFact(ids: string[], text: string, chat: string, isPrivate: boolean): Promise<string> {
  const person = (await findPerson(ids)) || (await touchPerson(ids, '', ''));
  const id = Math.random().toString(36).slice(2, 8);
  await collection('users').updateOne(
    { _id: person._id },
    { $push: { facts: { $each: [{ id, text: text.slice(0, 300), chat, private: isPrivate, at: new Date() }], $slice: -60 } } }
  );
  return id;
}

export async function removeFact(ids: string[], factId: string, chat: string, inDm: boolean): Promise<boolean> {
  const person = await findPerson(ids);
  if (!person) return false;
  const match: any = factId === 'all' ? {} : { id: factId };
  if (!inDm) match.chat = chat;
  const result = await collection('users').updateOne({ _id: person._id }, { $pull: { facts: match } });
  return result.modifiedCount > 0;
}

export async function setNickname(ids: string[], nickname: string): Promise<void> {
  const person = (await findPerson(ids)) || (await touchPerson(ids, '', ''));
  await collection('users').updateOne({ _id: person._id }, { $set: { nickname: nickname.slice(0, 40) } });
}

/** Facts that are safe to reveal in this chat. In a group, nothing learned privately or elsewhere gets through. */
export function visibleFacts(person: Person | null, chat: string, inDm: boolean): Fact[] {
  if (!person?.facts) return [];
  return inDm ? person.facts : person.facts.filter((f) => !f.private && f.chat === chat);
}

/* ───────── Chat log ───────── */

export interface Line { chat: string; msgId: string; sender: string; name: string; text: string; at: Date; }

export async function logLine(line: Line): Promise<void> {
  await collection('messages').insertOne(line);
}

export async function recentLines(chat: string, limit: number): Promise<Line[]> {
  const rows = await collection('messages').find({ chat }).sort({ at: -1 }).limit(limit).toArray();
  return rows.reverse();
}

/* ───────── Group settings and warnings ───────── */

export interface Settings { antilink?: 'off' | 'whatsapp' | 'all'; welcome?: string; goodbye?: string; warnings?: Record<string, number>; }

export async function getSettings(chat: string): Promise<Settings> {
  return (await collection('settings').findOne({ _id: chat })) || {};
}

export async function setSettings(chat: string, patch: Record<string, any>): Promise<void> {
  await collection('settings').updateOne({ _id: chat }, { $set: patch }, { upsert: true });
}
