import { proto } from '@whiskeysockets/baileys';
import { config } from '../config.js';
import { Ctx, displayName, userPart, resolveTargets } from '../context.js';
import { render, plain } from '../text.js';
import { Limb, TARGETS, fail, findMedia, list, pick, send, str } from './types.js';

const digits = (v: any) => String(v || '').replace(/\D/g, '');

async function onWhatsApp(ctx: Ctx, number: string): Promise<string | null> {
  const [hit] = (await ctx.sock.onWhatsApp(`${digits(number)}@s.whatsapp.net`)) || [];
  return hit?.exists ? hit.jid : null;
}

/** A phone number, or the name of a group the bot is in. */
async function destination(ctx: Ctx, to: string): Promise<string | null> {
  if (/^[+\d\s()-]{7,}$/.test(to)) return onWhatsApp(ctx, to);
  const groups: any[] = Object.values(await ctx.sock.groupFetchAllParticipating());
  const wanted = plain(to).toLowerCase();
  const hits = groups.filter((g) => plain(g.subject).toLowerCase().includes(wanted));
  return hits.length === 1 ? hits[0].id : null;
}

export const chatLimbs: Limb[] = [
  {
    name: 'send_message',
    description: 'Send a separate message, here or elsewhere. "to" (phone number or group name) is for the owner only. Your normal reply needs no tool.',
    params: { text: str(), to: str() },
    required: ['text'],
    who: (args) => (args.to ? 'owner' : 'anyone'),
    async run(ctx, { text, to }) {
      if (!to) {
        await send(ctx, { text: render(text) });
        return { ok: true, already_sent: true };
      }
      const jid = await destination(ctx, to);
      if (!jid) return fail('Could not find that number on WhatsApp or exactly one group with that name.');
      await ctx.sock.sendMessage(jid, { text: render(text) });
      return { ok: true, sent_to: to };
    }
  },
  {
    name: 'react',
    description: 'React with an emoji to this message or the replied one.',
    params: { emoji: str(), target: pick('this', 'quoted') },
    required: ['emoji'],
    async run(ctx, { emoji, target }) {
      const key = target === 'quoted' ? ctx.quoted?.key : ctx.msg?.key;
      if (!key) return fail('There is no message to react to.');
      await send(ctx, { react: { text: emoji, key } }, {});
      return { ok: true, reacted: emoji };
    }
  },
  {
    name: 'delete_message',
    description: 'Delete the replied-to message for everyone.',
    params: {},
    who: (_args, ctx) => (ctx.isGroup && !ctx.quoted?.fromMe ? 'admin' : 'anyone'),
    botAdmin: (_args, ctx) => !ctx.quoted?.fromMe,
    async run(ctx) {
      if (!ctx.quoted) return fail('They need to reply to the message they want gone.');
      if (!ctx.isGroup && !ctx.quoted.fromMe) return fail('In a DM you can only delete your own messages for everyone.');
      await ctx.sock.sendMessage(ctx.chat, { delete: ctx.quoted.key });
      return { ok: true, deleted: true };
    }
  },
  {
    name: 'pin_message',
    description: 'Pin or unpin the replied-to message.',
    params: { pin: { type: 'boolean' }, duration: pick('24h', '7d', '30d') },
    required: ['pin'],
    who: 'admin',
    botAdmin: true,
    async run(ctx, { pin, duration = '7d' }) {
      if (!ctx.quoted) return fail('They need to reply to the message to pin.');
      const time = ({ '24h': 86400, '7d': 604800, '30d': 2592000 } as any)[duration];
      const type = pin ? proto.PinInChat.Type.PIN_FOR_ALL : proto.PinInChat.Type.UNPIN_FOR_ALL;
      await ctx.sock.sendMessage(ctx.chat, { pin: ctx.quoted.key, type, time });
      return { ok: true, pinned: pin };
    }
  },
  {
    name: 'forward_message',
    description: 'Forward the replied-to message to a number or group name, or to "me" (the asker\'s DM).',
    params: { to: str() },
    required: ['to'],
    who: (args) => (args.to === 'me' ? 'anyone' : 'owner'),
    async run(ctx, { to }) {
      if (!ctx.quoted) return fail('They need to reply to the message to forward.');
      const jid = to === 'me' ? ctx.sender.id : await destination(ctx, to);
      if (!jid) return fail('Could not find that destination.');
      await ctx.sock.sendMessage(jid, { forward: { key: ctx.quoted.key, message: ctx.quoted.message } });
      return { ok: true, forwarded: true };
    }
  },
  {
    name: 'create_poll',
    description: 'Send a real WhatsApp poll.',
    params: { question: str(), options: list('2 to 12 choices'), multiple: { type: 'boolean' } },
    required: ['question', 'options'],
    async run(ctx, { question, options, multiple }) {
      const values = [...new Set<string>(options)].slice(0, 12);
      if (values.length < 2) return fail('A poll needs at least two different options.');
      await send(ctx, { poll: { name: question, values, selectableCount: multiple ? values.length : 1 } });
      return { ok: true, already_sent: true };
    }
  },
  {
    name: 'send_location',
    description: 'Send a map pin.',
    params: { latitude: { type: 'number' }, longitude: { type: 'number' }, name: str(), address: str() },
    required: ['latitude', 'longitude'],
    async run(ctx, { latitude, longitude, name, address }) {
      await send(ctx, { location: { degreesLatitude: latitude, degreesLongitude: longitude, name, address } });
      return { ok: true, already_sent: true };
    }
  },
  {
    name: 'send_contact',
    description: 'Send a contact card. who = "owner" (Frio), "me", "quoted", an @tag or a name. Use number only when someone typed a real phone number.',
    params: { who: str(), number: str('A full number with country code that a person typed'), name: str('Name to show on the card') },
    async run(ctx, { who, number, name }) {
      let phone = '';
      let label = name;
      if (/^(owner|frio)$/i.test(String(who || '').trim())) {
        if (!config.ownerNumber) return fail('The owner number has not been set.');
        phone = config.ownerNumber;
        label ||= 'Frio';
      } else if (who) {
        const [person] = await resolveTargets(ctx, [who]);
        if (!person) return fail('Could not work out who they mean.');
        if (!person.phone) return fail('WhatsApp hides that number from me. Do not guess it.');
        phone = person.phone;
        label ||= await displayName(person);
      } else {
        const typed = digits(number);
        // If an internal tag was passed as a number, swap in that member's real one
        const member = ctx.members.find((m) => m.aliases.some((a) => userPart(a) === typed));
        const real = member ? member.phone : typed;
        if (!real || !(await onWhatsApp(ctx, real))) return fail('That is not a number on WhatsApp. It needs the country code. Do not guess.');
        phone = real;
        label ||= `+${real}`;
      }
      const clean = String(label).replace(/\n/g, ' ');
      const vcard = `BEGIN:VCARD\nVERSION:3.0\nFN:${clean}\nTEL;type=CELL;waid=${phone}:+${phone}\nEND:VCARD`;
      await send(ctx, { contacts: { displayName: clean, contacts: [{ vcard }] } });
      return { ok: true, already_sent: true, number: `+${phone}` };
    }
  },
  {
    name: 'fetch_profile_picture',
    description: 'Get someone\'s profile picture (or "group" for this group) and send it here.',
    params: { targets: TARGETS },
    required: ['targets'],
    async run(ctx, { targets }) {
      const jid = targets[0] === 'group' ? ctx.chat : (await resolveTargets(ctx, targets))[0]?.id;
      if (!jid) return fail('Could not work out whose picture.');
      const url = await ctx.sock.profilePictureUrl(jid, 'image').catch(() => null);
      if (!url) return fail('No picture, or their privacy settings hide it.');
      await send(ctx, { image: { url } });
      return { ok: true, already_sent: true };
    }
  },
  {
    name: 'check_number',
    description: 'Check whether a phone number is on WhatsApp.',
    params: { number: str() },
    required: ['number'],
    who: 'owner',
    async run(ctx, { number }) {
      return { ok: true, on_whatsapp: Boolean(await onWhatsApp(ctx, number)) };
    }
  },
  {
    name: 'block_user',
    description: 'Block or unblock a contact.',
    params: { action: pick('block', 'unblock'), targets: TARGETS },
    required: ['action', 'targets'],
    who: 'owner',
    async run(ctx, { action, targets }) {
      const [person] = await resolveTargets(ctx, targets);
      if (!person) return fail('Who?');
      await ctx.sock.updateBlockStatus(person.id, action);
      return { ok: true, [action]: await displayName(person) };
    }
  },
  {
    name: 'manage_chats',
    description: 'Owner tools: join a group by invite link, leave this group, create a group, or list the groups you are in.',
    params: { action: pick('join', 'leave', 'create', 'list_groups'), inviteLink: str(), name: str(), numbers: list() },
    required: ['action'],
    who: 'owner',
    async run(ctx, { action, inviteLink, name, numbers = [] }) {
      if (action === 'join') {
        const code = String(inviteLink || '').split('chat.whatsapp.com/')[1]?.split(/[?\s]/)[0];
        if (!code) return fail('That is not a group invite link.');
        await ctx.sock.groupAcceptInvite(code);
        return { ok: true, joined: true };
      }
      if (action === 'create') {
        const members = numbers.map((n: string) => `${digits(n)}@s.whatsapp.net`);
        const group = await ctx.sock.groupCreate(name || 'New group', members);
        return { ok: true, created: group.subject };
      }
      if (action === 'leave') {
        if (!ctx.isGroup) return fail('Ask this inside the group you want me to leave.');
        await send(ctx, { text: render('Alright, I\'m out.') });
        await ctx.sock.groupLeave(ctx.chat);
        return { ok: true, left: true };
      }
      const groups: any[] = Object.values(await ctx.sock.groupFetchAllParticipating());
      return { ok: true, groups: groups.map((g) => ({ name: g.subject, members: g.participants.length })) };
    }
  },
  {
    name: 'my_profile',
    description: 'Change your own WhatsApp display name, about text, or profile picture (from an attached or generated image).',
    params: { field: pick('name', 'about', 'picture'), value: str() },
    required: ['field'],
    who: 'owner',
    async run(ctx, { field, value }) {
      if (field === 'picture') {
        const image = ctx.lastImage || (await findMedia(ctx, ['image']))?.buffer;
        if (!image) return fail('No image to use.');
        await ctx.sock.updateProfilePicture(ctx.sock.user.id, image);
      } else if (!value) return fail('Change it to what?');
      else if (field === 'name') await ctx.sock.updateProfileName(value);
      else await ctx.sock.updateProfileStatus(value);
      return { ok: true, updated: field };
    }
  }
];
