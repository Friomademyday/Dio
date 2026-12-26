# 𝖣𝗂𝗈𝗋𝗂𝗌𝗆𝗈𝗌

A WhatsApp agent by Pariaxios, built by Frio. You talk to it, it acts. No command syntax.

## How it works

```
message -> context (who, where, reply, tags, memory) -> brain (Gemini) -> limbs -> WhatsApp
                                                          ^                 |
                                                          +---- results ----+
```

The brain picks limbs, sees what each one returned, and only then answers. There are no keyword triggers.

```
persona/Diorismos.txt   who it is and how it talks
src/index.ts            boot, health check, scheduler tick
src/connection.ts       WhatsApp login (stored in MongoDB) and reconnects
src/router.ts           incoming messages, placeholder, replies, welcome, scheduled jobs
src/context.ts          who is speaking, who is tagged, group or DM
src/brain.ts            the model loop
src/limbs/              group, chat, media, memory
src/store.ts            MongoDB: people, chat log, settings, jobs
src/text.ts             formatting and the sans font
src/config.ts           environment variables
```

To add a limb, add one object to a file in `src/limbs/`. The brain sees it automatically.

## Deploy on Railway

1. Push this folder to a **private** GitHub repo.
2. Create a MongoDB database (Atlas free tier works, or Railway's MongoDB plugin). For Atlas, allow network access from anywhere (0.0.0.0/0) and use a strong password.
3. In Railway: New Project, Deploy from GitHub repo. It builds from the Dockerfile.
4. Add the variables below, then deploy.
5. Open the deploy logs, copy the pairing code, and on the bot's phone go to Linked devices > Link a device > Link with phone number.

| Variable | Required | Notes |
| --- | --- | --- |
| `GEMINI_API_KEY` | yes | |
| `MONGODB_URI` | yes | Include a database name, e.g. `.../diorismos` |
| `PHONE_NUMBER` | yes | Bot's number with country code, digits only |
| `OWNER_NUMBER` | recommended | Your own number. Unlocks owner actions |
| `FONT_STYLE` | no | `sans` (default) or `plain` |
| `DM_MODE` | no | `all` (default) or `owner` |
| `PAIRING_METHOD` | no | `code` (default) or `qr` |

The rest are listed in `.env.example`.

**Stop any old Rubix deployment that uses the same number first.** Two sessions fighting causes disconnect loops. Run one replica only.

If pairing fails: check `PHONE_NUMBER`, remove stale linked devices on the phone, empty the `auth` collection in MongoDB, redeploy. If codes keep failing, set `PAIRING_METHOD=qr`.

## Talking to it

In DMs just talk. In groups tag it, reply to it, or say its name.

- "yo change the group picture to this" (with or replying to an image)
- "abeg remove this guy" (replying to him)
- "how many Nigerians dey here"
- "approve 5 of the pending requests"
- "lock the group at 10pm every night"
- "draw a neon fox and make it a sticker"
- "say that as a voice note"
- "remind me in 20 minutes to check the rice"

Admin actions need the person asking to be a group admin (or the owner), and Diorismos to be an admin.

## Limits

- WhatsApp has no custom fonts. The sans look uses Unicode letters, which screen readers and WhatsApp search handle badly. Set `FONT_STYLE=plain` to turn it off.
- It cannot make or answer calls, or post status updates.
- Baileys is an unofficial client. WhatsApp can ban numbers that use it, so use a spare number and avoid bulk messaging.
- Chat lines are kept for 14 days. Facts about people are kept until forgotten.
