import { execFile } from 'child_process';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import sharp from 'sharp';
import webp from 'node-webpmux';
import { config } from '../config.js';
import { generate } from '../keys.js';
import { BRITISH_VOICES, speak } from '../voice.js';
import { render } from '../text.js';
import { Limb, fail, findMedia, pick, send, str } from './types.js';

/** Runs ffmpeg on a buffer through temporary files. */
async function ffmpeg(input: Buffer, extension: string, args: string[], inputArgs: string[] = []): Promise<Buffer> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dio-'));
  const source = path.join(dir, 'in');
  const target = path.join(dir, `out.${extension}`);
  try {
    await fs.writeFile(source, input);
    await new Promise<void>((resolve, reject) => {
      execFile('ffmpeg', ['-y', ...inputArgs, '-i', source, ...args, target], { timeout: 90000 }, (err, _out, stderr) =>
        err ? reject(new Error(String(stderr).slice(-300))) : resolve()
      );
    });
    return await fs.readFile(target);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

const VOICE_ARGS = ['-vn', '-c:a', 'libopus', '-b:a', '48k', '-ar', '48000', '-ac', '1'];

async function stickerise(buffer: Buffer, animated: boolean): Promise<Buffer> {
  const image = animated
    ? await ffmpeg(buffer, 'webp', [
        '-t', '6', '-an', '-vf',
        'fps=12,scale=512:512:force_original_aspect_ratio=decrease,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000',
        '-c:v', 'libwebp', '-loop', '0', '-q:v', '40'
      ])
    : await sharp(buffer).resize(512, 512, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } }).webp().toBuffer();

  const json = Buffer.from(JSON.stringify({
    'sticker-pack-id': 'com.pariaxios.diorismos',
    'sticker-pack-name': '𝖣𝗂𝗈𝗋𝗂𝗌𝗆𝗈𝗌',
    'sticker-pack-publisher': 'Pariaxios'
  }));
  const header = Buffer.from([0x49, 0x49, 0x2a, 0, 8, 0, 0, 0, 1, 0, 0x41, 0x57, 7, 0, 0, 0, 0, 0, 0x16, 0, 0, 0]);
  header.writeUInt32LE(json.length, 14);
  const file = new webp.Image();
  await file.load(image);
  file.exif = Buffer.concat([header, json]);
  return file.save(null);
}

const partsOf = (response: any): any[] => response.candidates?.[0]?.content?.parts || [];

/** New images come from Cloudflare Workers AI (FLUX schnell), so they never touch the brain's limits. */
async function paint(prompt: string): Promise<Buffer> {
  if (!config.cfAccountId || !config.cfToken) throw new Error('Image making has not been set up yet.');
  const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${config.cfAccountId}/ai/run/@cf/black-forest-labs/flux-1-schnell`,
    {
      method: 'POST',
      headers: { authorization: `Bearer ${config.cfToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: prompt.slice(0, 2048), steps: 6 }),
      signal: AbortSignal.timeout(90000)
    }
  );
  const data: any = await response.json().catch(() => ({}));
  if (!response.ok || !data.result?.image) {
    console.error('Image service failed:', response.status, JSON.stringify(data.errors || data));
    throw new Error('Image making is unavailable right now.');
  }
  return Buffer.from(data.result.image, 'base64');
}

async function research(prompt: string, tool: any): Promise<{ answer: string; sources: string[] }> {
  const response = await generate({ contents: prompt, config: { tools: [tool] } });
  const chunks = response.candidates?.[0]?.groundingMetadata?.groundingChunks || [];
  return { answer: response.text || '', sources: chunks.slice(0, 3).map((c: any) => c.web?.uri).filter(Boolean) };
}

export const mediaLimbs: Limb[] = [
  {
    name: 'generate_image',
    description: 'Create a new image from a description and send it. It cannot edit existing photos. Set send=false only if it is just for a profile picture.',
    params: { prompt: str('Detailed description of the picture, in English'), caption: str(), send: { type: 'boolean' } },
    required: ['prompt'],
    async run(ctx, args) {
      const image = await paint(args.prompt);
      ctx.lastImage = image;
      if (args.send !== false) await send(ctx, { image, ...(args.caption ? { caption: render(args.caption) } : {}) });
      return { ok: true, image_ready: true, already_sent: args.send !== false };
    }
  },
  {
    name: 'send_voice_note',
    description: 'Speak as a WhatsApp voice note. The text is read aloud word for word, so write it the way people talk, in English, with no formatting or emoji.',
    params: { text: str(), voice: pick(...BRITISH_VOICES) },
    required: ['text'],
    async run(ctx, { text, voice }) {
      (ctx as any).presence = 'recording';
      await ctx.sock.sendPresenceUpdate('recording', ctx.chat).catch(() => undefined);
      const speech = await speak(text, voice);
      const opus = await ffmpeg(speech.pcm, 'ogg', VOICE_ARGS, ['-f', 'f32le', '-ar', String(speech.rate), '-ac', '1']);
      await send(ctx, { audio: opus, mimetype: 'audio/ogg; codecs=opus', ptt: true });
      return { ok: true, already_sent: true };
    }
  },
  {
    name: 'make_sticker',
    description: 'Turn the attached or replied image, video or GIF (or the image you just generated) into a sticker.',
    params: {},
    async run(ctx) {
      const media = ctx.lastImage
        ? { buffer: ctx.lastImage, kind: 'image' }
        : await findMedia(ctx, ['image', 'video', 'sticker']);
      if (!media) return fail('Need an image or short video: attached or replied to.');
      await send(ctx, { sticker: await stickerise(media.buffer, media.kind === 'video') });
      return { ok: true, already_sent: true };
    }
  },
  {
    name: 'convert_media',
    description: 'Extract audio from a video, turn audio into a voice note, or turn a sticker back into an image.',
    params: { to: pick('audio', 'voice_note', 'image') },
    required: ['to'],
    async run(ctx, { to }) {
      if (to === 'image') {
        const sticker = await findMedia(ctx, ['sticker']);
        if (!sticker) return fail('Reply to a sticker.');
        await send(ctx, { image: await sharp(sticker.buffer).png().toBuffer() });
        return { ok: true, already_sent: true };
      }
      const media = await findMedia(ctx, ['video', 'audio']);
      if (!media) return fail('Reply to a video or audio message.');
      if (to === 'voice_note') {
        await send(ctx, { audio: await ffmpeg(media.buffer, 'ogg', VOICE_ARGS), mimetype: 'audio/ogg; codecs=opus', ptt: true });
      } else {
        await send(ctx, { audio: await ffmpeg(media.buffer, 'mp3', ['-vn', '-b:a', '128k']), mimetype: 'audio/mpeg' });
      }
      return { ok: true, already_sent: true };
    }
  },
  {
    name: 'send_file',
    description: 'Write a file and send it as a document: code, txt, md, csv, json, html. Use for long code or anything they want to keep.',
    params: { filename: str('With extension'), content: str(), caption: str() },
    required: ['filename', 'content'],
    async run(ctx, { filename, content, caption }) {
      const fileName = path.basename(String(filename));
      await send(ctx, {
        document: Buffer.from(content, 'utf-8'),
        fileName,
        mimetype: fileName.endsWith('.csv') ? 'text/csv' : fileName.endsWith('.html') ? 'text/html' : 'text/plain',
        ...(caption ? { caption: render(caption) } : {})
      });
      return { ok: true, already_sent: true };
    }
  },
  {
    name: 'web_search',
    description: 'Search the live web for news, prices, scores, weather or anything that may have changed.',
    params: { query: str() },
    required: ['query'],
    async run(_ctx, { query }) {
      return { ok: true, ...(await research(query, { googleSearch: {} })) };
    }
  },
  {
    name: 'read_link',
    description: 'Open a web page someone shared and pull out what they need.',
    params: { url: str(), question: str() },
    required: ['url'],
    async run(_ctx, { url, question }) {
      return { ok: true, ...(await research(`${question || 'Summarise this page.'}\n${url}`, { urlContext: {} })) };
    }
  }
];
