import { config } from './config.js';

/* WhatsApp has no custom fonts. The closest thing is Unicode mathematical sans-serif letters,
   the same alphabet the name 𝖣𝗂𝗈𝗋𝗂𝗌𝗆𝗈𝗌 is written in. Code, links, emails and mentions stay plain
   so they still copy, open and tag correctly. */
const PROTECTED = /(```[\s\S]*?```|`[^`\n]+`|https?:\/\/\S+|wa\.me\/\S+|chat\.whatsapp\.com\/\S+|[\w.+-]+@[\w-]+\.[\w.]+|@\d+)/g;

export function applyFont(text: string): string {
  if (config.fontStyle !== 'sans') return text;
  return text
    .split(PROTECTED)
    .map((part, index) =>
      index % 2 === 1
        ? part
        : part.replace(/[A-Za-z]/g, (letter) => {
            const code = letter.charCodeAt(0);
            return String.fromCodePoint(code <= 90 ? 0x1d5a0 + code - 65 : 0x1d5ba + code - 97);
          })
    )
    .join('');
}

/** Turns any Markdown the model slips into WhatsApp's own formatting. */
export function toWhatsApp(text: string): string {
  return text
    .split(/(```[\s\S]*?```)/g)
    .map((part) => {
      if (part.startsWith('```')) return part.replace(/^```[\w+-]*\n/, '```\n');
      return part
        .replace(/^\s{0,3}#{1,6}\s+(.+)$/gm, '*$1*')
        .replace(/\*\*([^*\n]+)\*\*/g, '*$1*')
        .replace(/~~([^~\n]+)~~/g, '~$1~')
        .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '$1: $2')
        .replace(/\n{3,}/g, '\n\n');
    })
    .join('')
    .trim();
}

export const render = (text: string) => applyFont(toWhatsApp(text));

/** Reads styled Unicode (including our own) back as ordinary letters. */
export const plain = (text: string) => (text || '').normalize('NFKC');
