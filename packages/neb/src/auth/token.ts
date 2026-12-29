import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import { FsSafeError, root } from '@openclaw/fs-safe';

const digest = (s: string) => createHash('sha256').update(s, 'utf8').digest();

/** Constant-time comparison that does not leak length differences. */
export function tokenEquals(expected: string, given: string | undefined | null): boolean {
  if (typeof given !== 'string' || given.length === 0) return false;
  return timingSafeEqual(digest(expected), digest(given));
}

export function generateToken(): string {
  return randomBytes(32).toString('base64url');
}

export interface ResolvedToken {
  token: string;
  source: 'config' | 'file' | 'generated';
}

async function readTokenFile(path: string): Promise<ResolvedToken> {
  // Existing credentials may be read-only projected secrets, including symlinks.
  const token = (await readFile(path, 'utf8')).trim();
  if (!token) throw new Error(`Token file ${path} is empty. Supply a token or remove the empty file and retry to generate one.`);
  return { token, source: 'file' };
}

/** Use explicit configuration first, generating a persistent PSK only for an absent file. */
export async function resolveToken(explicit: string | undefined, tokenFile: string): Promise<ResolvedToken> {
  if (explicit) return { token: explicit, source: 'config' };
  try {
    return await readTokenFile(tokenFile);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  await mkdir(dirname(tokenFile), { recursive: true, mode: 0o700 });
  const dir = await root(dirname(tokenFile), { mutationSymlinks: 'reject' });
  const token = generateToken();
  try {
    // Stage privately (0600 or a protected Windows ACL) before publishing
    // the complete credential without replacing any existing entry.
    await dir.create('./' + basename(tokenFile), token + '\n', { private: true, atomic: true, mkdir: false });
  } catch (err) {
    if (!(err instanceof FsSafeError) || err.code !== 'already-exists') throw err;
    return readTokenFile(tokenFile);
  }
  return { token, source: 'generated' };
}

/** HMAC key for signed URLs, derived from the PSK so rotating the token invalidates them. */
export function deriveKey(token: string, purpose: string): Buffer {
  return createHash('sha256').update(`ozwell-computer:${purpose}:`).update(token).digest();
}
