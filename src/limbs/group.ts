import { Ctx, Member, displayName, forgetGroup, isOwnerMember, isSelf, loadGroup, resolveTargets, userPart } from '../context.js';
import { collection, getSettings, setSettings } from '../store.js';
import { render } from '../text.js';
import { Limb, TARGETS, fail, findMedia, list, pick, send, str } from './types.js';

const digits = (v: any) => String(v || '').replace(/\D/g, '');

async function refresh(ctx: Ctx): Promise<void> {
  forgetGroup(ctx.chat);
  await loadGroup(ctx);
}

/** Builds the list of people an action applies to, never including the bot, the owner or the group creator. */
async function chosen(ctx: Ctx, args: any): Promise<Member[]> {
  let people: Member[] = [];
  if (args.targets?.length) people = await resolveTargets(ctx, args.targets);
  else if (args.countryCode) people = ctx.members.filter((m) => m.phone.startsWith(digits(args.countryCode)) && !m.admin);
  else if (args.count) people = ctx.members.filter((m) => !m.admin);

  if (args.action === 'remove' || args.action === 'demote') {
    const creator = [ctx.meta.owner, ctx.meta.ownerPn].filter(Boolean);
    people = people.filter((m) => !isSelf(ctx, m) && !isOwnerMember(m) && !m.aliases.some((a) => creator.includes(a)));
  }
  if (args.count) people = people.slice(0, Number(args.count));
  return people;
}

const names = async (people: Member[]) => Promise.all(people.map(displayName));

async function pendingRequests(ctx: Ctx): Promise<{ jid: string; phone: string }[]> {
  const rows = (await ctx.sock.groupRequestParticipantsList(ctx.chat)) || [];
  return rows.map((r: any) => {
    const phoneJid = [r.phone_number, r.jid].find((j) => String(j || '').endsWith('@s.whatsapp.net'));
    return { jid: r.jid, phone: phoneJid ? userPart(phoneJid) : '' };
  });
}

export const groupLimbs: Limb[] = [
  {
    name: 'group_overview',
    description: 'Facts about this group: size, admins, creation date, settings, pending join requests, anti-link state.',
    params: {},
    group: true,
    async run(ctx) {
      const settings = await getSettings(ctx.chat);
      let pending: number | string = 'unknown (need admin)';
      if (ctx.botIsAdmin) pending = (await pendingRequests(ctx)).length;
      return {
        ok: true,
        name: ctx.meta.subject,
        description: ctx.meta.desc || '',
        created: ctx.meta.creation ? new Date(ctx.meta.creation * 1000).toDateString() : 'unknown',
        members: ctx.members.length,
        admins: await names(ctx.members.filter((m) => m.admin)),
        only_admins_can_send: Boolean(ctx.meta.announce),
        only_admins_can_edit_info: Boolean(ctx.meta.restrict),
        disappearing_seconds: ctx.meta.ephemeralDuration || 0,
        pending_requests: pending,
        anti_link: settings.antilink || 'off'
      };
    }
  },
  {
    name: 'list_members',
    description: 'Look up or count members. "quiet" means no message seen in the last 14 days of the log.',
    params: { filter: pick('all', 'admins', 'non_admins', 'quiet'), countryCode: str('Dial code such as 234 or 92'), name: str() },
    group: true,
    async run(ctx, { filter = 'all', countryCode, name }) {
      let people = ctx.members;
      if (filter === 'admins') people = people.filter((m) => m.admin);
      if (filter === 'non_admins') people = people.filter((m) => !m.admin);
      if (filter === 'quiet') {
        const active: string[] = await collection('messages').distinct('sender', { chat: ctx.chat });
        people = people.filter((m) => !isSelf(ctx, m) && !m.aliases.some((a) => active.includes(a)));
      }
      const unknownNumbers = countryCode ? people.filter((m) => !m.phone).length : 0;
      if (countryCode) people = people.filter((m) => m.phone.startsWith(digits(countryCode)));
      if (name) people = await resolveTargets(ctx, [name]);
      const shown = people.slice(0, 80);
      const labels = await names(shown);
      return {
        ok: true,
        count: people.length,
        members: shown.map((m, i) => ({ name: labels[i], tag: `@${userPart(m.id)}`, admin: m.admin })),
        ...(unknownNumbers ? { hidden_numbers_not_counted: unknownNumbers } : {})
      };
    }
  },
  {
    name: 'manage_members',
    description: 'Remove (kick), promote or demote members. Pick them with targets, or countryCode, or count (first N non-admins).',
    params: { action: pick('remove', 'promote', 'demote'), targets: TARGETS, countryCode: str(), count: { type: 'integer' } },
    required: ['action'],
    group: true,
    who: 'admin',
    botAdmin: true,
    async risk(ctx, args) {
      const people = await chosen(ctx, args);
      return people.length > 3 ? `${args.action} ${people.length} members` : null;
    },
    async run(ctx, args) {
      const people = await chosen(ctx, args);
      if (!people.length) return fail('Could not match anyone. Ask them to tag or reply to the person.');
      const labels = await names(people);
      const results: any[] = [];
      for (let i = 0; i < people.length; i += 20) {
        const batch = people.slice(i, i + 20).map((m) => m.id);
        results.push(...(await ctx.sock.groupParticipantsUpdate(ctx.chat, batch, args.action)));
      }
      await refresh(ctx);
      const failed = results.filter((r) => r.status && r.status !== '200');
      return { ok: failed.length < people.length, action: args.action, people: labels, failed: failed.length };
    }
  },
  {
    name: 'add_members',
    description: 'Add people to this group by phone number with country code. Sends them the invite link if their privacy blocks adding.',
    params: { numbers: list() },
    required: ['numbers'],
    group: true,
    who: 'admin',
    botAdmin: true,
    async run(ctx, { numbers }) {
      const jids = numbers.map((n: string) => `${digits(n)}@s.whatsapp.net`);
      const results = await ctx.sock.groupParticipantsUpdate(ctx.chat, jids, 'add');
      const report: any[] = [];
      for (let i = 0; i < results.length; i++) {
        const code = String(results[i].status);
        let outcome = code === '200' ? 'added' : code === '409' ? 'already in the group' : `not added (code ${code})`;
        if (code === '403' || code === '408') {
          const link = `https://chat.whatsapp.com/${await ctx.sock.groupInviteCode(ctx.chat)}`;
          await ctx.sock.sendMessage(jids[i], { text: render(`You were invited to ${ctx.meta.subject}: ${link}`) });
          outcome = 'could not be added directly, invite link sent to them';
        }
        report.push({ number: userPart(jids[i]), outcome });
      }
      await refresh(ctx);
      return { ok: true, report };
    }
  },
  {
    name: 'join_requests',
    description: 'List, approve or reject pending requests to join. Optionally limit by amount or countryCode.',
    params: { action: pick('list', 'approve', 'reject'), amount: { type: 'integer' }, countryCode: str() },
    required: ['action'],
    group: true,
    who: 'admin',
    botAdmin: true,
    async run(ctx, { action, amount, countryCode }) {
      let rows = await pendingRequests(ctx);
      if (countryCode) rows = rows.filter((r) => r.phone.startsWith(digits(countryCode)));
      if (action === 'list') return { ok: true, count: rows.length, numbers: rows.slice(0, 50).map((r) => r.phone || 'hidden') };
      if (amount) rows = rows.slice(0, amount);
      if (!rows.length) return { ok: true, processed: 0, note: 'No matching requests in the queue.' };
      await ctx.sock.groupRequestParticipantsUpdate(ctx.chat, rows.map((r) => r.jid), action);
      return { ok: true, processed: rows.length, action };
    }
  },
  {
    name: 'group_settings',
    description: 'Change group name, description, who can send (mute/close), who can edit info, who can add members, join approval, or disappearing messages.',
    params: {
      setting: pick('name', 'description', 'only_admins_send', 'only_admins_edit_info', 'only_admins_add_members', 'join_approval', 'disappearing'),
      value: str('New text, or "on"/"off", or for disappearing: off, 24h, 7d, 90d')
    },
    required: ['setting', 'value'],
    group: true,
    who: 'admin',
    botAdmin: true,
    async run(ctx, { setting, value }) {
      const on = /^(on|true|yes|1)$/i.test(value);
      const { sock, chat } = ctx;
      if (setting === 'name') await sock.groupUpdateSubject(chat, value.slice(0, 100));
      else if (setting === 'description') await sock.groupUpdateDescription(chat, value);
      else if (setting === 'only_admins_send') await sock.groupSettingUpdate(chat, on ? 'announcement' : 'not_announcement');
      else if (setting === 'only_admins_edit_info') await sock.groupSettingUpdate(chat, on ? 'locked' : 'unlocked');
      else if (setting === 'only_admins_add_members') await sock.groupMemberAddMode(chat, on ? 'admin_add' : 'all_member_add');
      else if (setting === 'join_approval') await sock.groupJoinApprovalMode(chat, on ? 'on' : 'off');
      else if (setting === 'disappearing') {
        const seconds = ({ off: 0, '24h': 86400, '7d': 604800, '90d': 7776000 } as any)[value.toLowerCase()];
        if (seconds === undefined) return fail('Timer must be off, 24h, 7d or 90d.');
        await sock.groupToggleEphemeral(chat, seconds);
      }
      await refresh(ctx);
      return { ok: true, setting, value };
    }
  },
  {
    name: 'group_picture',
    description: 'Change or remove the group profile picture. Source "attached" covers an image on this message or the replied one; "generated" is the image you just made.',
    params: { source: pick('attached', 'generated', 'remove') },
    required: ['source'],
    group: true,
    who: 'admin',
    botAdmin: true,
    async run(ctx, { source }) {
      if (source === 'remove') {
        await ctx.sock.removeProfilePicture(ctx.chat);
        return { ok: true, removed: true };
      }
      const image = source === 'generated' ? ctx.lastImage : (await findMedia(ctx, ['image']))?.buffer;
      if (!image) return fail('No image found. Ask them to send one or reply to one.');
      await ctx.sock.updateProfilePicture(ctx.chat, image);
      return { ok: true, updated: true };
    }
  },
  {
    name: 'group_link',
    description: 'Get the invite link, or reset it so the old one dies.',
    params: { action: pick('get', 'reset') },
    required: ['action'],
    group: true,
    who: 'admin',
    botAdmin: true,
    async run(ctx, { action }) {
      const code = action === 'reset' ? await ctx.sock.groupRevokeInvite(ctx.chat) : await ctx.sock.groupInviteCode(ctx.chat);
      return { ok: true, link: `https://chat.whatsapp.com/${code}` };
    }
  },
  {
    name: 'tag_members',
    description: 'Send a message that notifies people. visible=true lists their tags, false is a silent hidetag. Without targets it tags everyone.',
    params: { message: str(), visible: { type: 'boolean' }, onlyAdmins: { type: 'boolean' }, targets: TARGETS },
    required: ['message'],
    group: true,
    who: (args) => (args.targets?.length || args.onlyAdmins ? 'anyone' : 'admin'),
    async run(ctx, { message, visible, onlyAdmins, targets }) {
      let people = targets?.length ? await resolveTargets(ctx, targets) : ctx.members.filter((m) => !isSelf(ctx, m));
      if (onlyAdmins) people = people.filter((m) => m.admin);
      if (!people.length) return fail('Nobody to tag.');
      const tags = visible || targets?.length ? '\n\n' + people.map((m) => `@${userPart(m.id)}`).join(' ') : '';
      await send(ctx, { text: render(message || 'Attention') + tags, mentions: people.map((m) => m.id) });
      return { ok: true, tagged: people.length, already_sent: true };
    }
  },
  {
    name: 'moderation',
    description: 'Anti-link guard, welcome/goodbye messages ({name} and {group} are filled in, empty text turns it off), and member warnings.',
    params: {
      action: pick('antilink', 'welcome', 'goodbye', 'warn', 'clear_warnings', 'show_warnings'),
      value: str('antilink: off, whatsapp or all. welcome/goodbye: the message. warn: the reason.'),
      targets: TARGETS
    },
    required: ['action'],
    group: true,
    who: (args) => (args.action === 'show_warnings' ? 'anyone' : 'admin'),
    botAdmin: (args) => args.action === 'antilink' && args.value !== 'off',
    async run(ctx, { action, value = '', targets }) {
      if (action === 'antilink') {
        const mode = ['off', 'whatsapp', 'all'].includes(value) ? value : 'whatsapp';
        await setSettings(ctx.chat, { antilink: mode });
        return { ok: true, antilink: mode };
      }
      if (action === 'welcome' || action === 'goodbye') {
        await setSettings(ctx.chat, { [action]: value });
        return { ok: true, [action]: value || 'turned off' };
      }
      const people = await resolveTargets(ctx, targets || []);
      if (!people.length) return fail('Who? Ask them to tag or reply to the person.');
      const settings = await getSettings(ctx.chat);
      const report: any[] = [];
      for (const member of people) {
        const key = userPart(member.id);
        let total = settings.warnings?.[key] || 0;
        if (action === 'warn') total += 1;
        if (action === 'clear_warnings') total = 0;
        if (action !== 'show_warnings') await setSettings(ctx.chat, { [`warnings.${key}`]: total });
        report.push({ name: await displayName(member), tag: `@${key}`, warnings: total });
      }
      return { ok: true, reason: value, report };
    }
  }
];
