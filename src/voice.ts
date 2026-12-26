import { config } from './config.js';

/* Kokoro runs on our own server: no key, no quota. */
export const BRITISH_VOICES = ['bf_emma', 'bf_isabella', 'bf_alice', 'bf_lily'];
const MODEL = 'onnx-community/Kokoro-82M-v1.0-ONNX';

let model: Promise<any> | undefined;
let queue: Promise<any> = Promise.resolve();

export function load(): Promise<any> {
  model ||= (async () => {
    const kokoro: any = await import('kokoro-js');
    return kokoro.KokoroTTS.from_pretrained(MODEL, { dtype: 'q8', device: 'cpu' });
  })().catch((err) => {
    model = undefined;
    throw err;
  });
  return model;
}

/** Kokoro silently cuts off long input, so speech is made a few sentences at a time. */
export function chunks(text: string, limit = 300): string[] {
  const clean = text
    .replace(/[*_~`>#]/g, '')
    .replace(/\p{Extended_Pictographic}/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  const out: string[] = [];
  for (const sentence of clean.match(/[^.!?;]+[.!?;]*/g) || []) {
    const pieces = sentence.trim().match(new RegExp(`.{1,${limit}}(\\s|$)|.{1,${limit}}`, 'g')) || [];
    for (const piece of pieces.map((p) => p.trim()).filter(Boolean)) {
      const last = out[out.length - 1];
      if (last && last.length + piece.length < limit) out[out.length - 1] = `${last} ${piece}`;
      else out.push(piece);
    }
  }
  return out;
}

/** Returns raw 32-bit float audio. One voice note is generated at a time to keep memory flat. */
export function speak(text: string, voice?: string): Promise<{ pcm: Buffer; rate: number }> {
  const job = queue.then(async () => {
    const tts = await load();
    const parts: Buffer[] = [];
    let rate = 24000;
    for (const chunk of chunks(text)) {
      const audio = await tts.generate(chunk, { voice: voice || config.voiceName, speed: config.voiceSpeed });
      rate = audio.sampling_rate;
      parts.push(Buffer.from(audio.audio.buffer, audio.audio.byteOffset, audio.audio.byteLength));
    }
    if (!parts.length) throw new Error('There was nothing to say.');
    return { pcm: Buffer.concat(parts), rate };
  });
  queue = job.catch(() => undefined);
  return job;
}
