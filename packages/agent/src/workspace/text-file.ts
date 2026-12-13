import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

export type Eol = '\n' | '\r\n';

export interface DecodedText {
  /** Content without BOM, with original line endings. */
  text: string;
  bom: boolean;
  eol: Eol;
}

const BOM = '﻿';

/** Heuristic used by git: a NUL byte in the first 8000 bytes means binary. */
export function isProbablyBinary(buf: Buffer): boolean {
  return buf.subarray(0, 8000).includes(0);
}

/** CRLF if it's the majority line ending, else LF. */
export function detectEol(text: string): Eol {
  const crlf = (text.match(/\r\n/g) ?? []).length;
  const lf = (text.match(/\n/g) ?? []).length - crlf;
  return crlf > lf ? '\r\n' : '\n';
}

export function toLf(text: string): string {
  return text.replace(/\r\n/g, '\n');
}

export function fromLf(text: string, eol: Eol): string {
  return eol === '\n' ? text : text.replace(/\n/g, '\r\n');
}

export function decodeText(raw: string): DecodedText {
  const bom = raw.startsWith(BOM);
  const text = bom ? raw.slice(1) : raw;
  return { text, bom, eol: detectEol(text) };
}

/** Re-applies BOM and line endings to LF-normalised content. */
export function encodeText(lfText: string, like: Pick<DecodedText, 'bom' | 'eol'>): string {
  return (like.bom ? BOM : '') + fromLf(lfText, like.eol);
}

/** Reads a file as UTF-8, or returns null if it doesn't exist. */
export async function readTextOrNull(abs: string): Promise<string | null> {
  try {
    return await readFile(abs, 'utf8');
  } catch (err) {
    if (typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Writes via a temp file in the same directory + rename, so readers never see a half-written file.
 * Retries the rename briefly on Windows sharing violations (editors, antivirus, indexers).
 */
export async function atomicWrite(abs: string, content: string): Promise<void> {
  const dir = path.dirname(abs);
  await mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(abs)}.${randomBytes(6).toString('hex')}.lp-tmp`);
  await writeFile(tmp, content, 'utf8');
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(tmp, abs);
      return;
    } catch (err) {
      const code = typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined;
      if (attempt < 5 && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')) {
        await sleep(50 * (attempt + 1));
        continue;
      }
      await rm(tmp, { force: true });
      throw err;
    }
  }
}

/** Keeps the head and tail of long text, marking what was cut from the middle. */
export function truncateMiddle(
  text: string,
  maxChars: number,
): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  const head = Math.floor(maxChars * 0.6);
  const tail = maxChars - head;
  const omitted = text.length - head - tail;
  return {
    text: `${text.slice(0, head)}\n… [${omitted} characters omitted] …\n${text.slice(text.length - tail)}`,
    truncated: true,
  };
}
