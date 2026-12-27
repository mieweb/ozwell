import { createHmac, timingSafeEqual } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { join, posix } from 'node:path';
import { configureFsSafeNative, FsSafeError, root, type Root } from '@openclaw/fs-safe';
import { ApiError } from '../errors.js';

// Require descriptor-relative mutations on the supported native platforms.
// Never downgrade to a pathname-only write if the platform binding is missing.
configureFsSafeNative({ mode: 'require' });

type FileConfig = { fsRoot: string };
const roots = new WeakMap<FileConfig, Promise<Root>>();

/** An API path always names an entry relative to the owner's directory. */
export function filePath(input: string | undefined): string {
  if (!input || typeof input !== 'string' || input.includes('\0')) throw new ApiError('invalid_request', 'a valid path is required');
  const path = process.platform === 'win32' ? input.replaceAll('\\', '/') : input;
  if (path.split('/').includes('..') || (process.platform === 'win32' && (path.includes(':') || path.startsWith('//'))))
    throw new ApiError('permission_denied', 'path escapes the filesystem root');
  const name = posix.normalize(path.replace(/^\/+/, '')).replace(/\/$/, '');
  // A literal "~" directory is a file name, never the host user's home.
  return name === '~' || name.startsWith('~/') ? './' + name : name;
}

/** Keep the same root identity for the lifetime of this server, across HTTP and MCP. */
export async function withFiles<T>(config: FileConfig, operation: (files: Root) => Promise<T>): Promise<T> {
  let files = roots.get(config);
  if (!files) {
    files = root(config.fsRoot, { symlinks: 'reject', mutationSymlinks: 'reject' }).catch(error => {
      // An initial lookup can fail while a shared volume is still mounting.
      roots.delete(config);
      throw error;
    });
    roots.set(config, files);
  }
  try {
    return await operation(await files);
  } catch (error) {
    if (!(error instanceof FsSafeError)) throw error;
    switch (error.code) {
      case 'not-found': throw new ApiError('path_not_found', 'file or directory not found');
      case 'not-file': case 'not-empty': case 'already-exists': throw new ApiError('invalid_request', error.message);
      case 'too-large': throw new ApiError('limit_exceeded', 'file exceeds the permitted size');
      case 'helper-unavailable': case 'unsupported-platform':
        throw new ApiError('feature_unsupported', 'File sharing requires the native filesystem binding for this platform');
      default:
        if (error.category === 'policy' || error.code === 'permission-denied' || error.code === 'path-mismatch')
          throw new ApiError('permission_denied', 'path is not accessible within the shared directory');
        throw error;
    }
  }
}

/** Windows supports native handle-relative removal only for single entries.
 * Preflight a bounded tree without following junctions, close the walk, then
 * let Root revalidate and delete each entry, children before parents. */
export async function removeTreeByEntry(files: Root, path: string, directory: Awaited<ReturnType<Root['stat']>>): Promise<void> {
  const paths = [{ path, identity: directory.exactIdentity }];
  for await (const entry of files.walk(path, {
    symlinkPolicy: 'include', order: 'filesystem', maxEntries: 99_999, maxDepth: 64,
    limitBehavior: 'throw', onDirectoryError: 'throw',
  })) {
    if (entry.kind !== 'directory' && entry.kind !== 'file')
      throw new ApiError('permission_denied', 'cannot remove a tree containing links or special files');
    // Keep a literal leading "~" from being interpreted as the user's home.
    const child = './' + entry.relativePath;
    paths.push({ path: child, identity: (await files.stat(child)).exactIdentity });
  }
  // The requested directory may have changed between the initial stat and
  // the first iteration. Reject that change before touching any children.
  const currentDirectory = (await files.stat(path)).exactIdentity;
  if (!currentDirectory?.ino || currentDirectory.dev !== directory.exactIdentity?.dev || currentDirectory.ino !== directory.exactIdentity.ino)
    throw new ApiError('permission_denied', 'directory changed during removal');
  for (const { path: name, identity } of paths.reverse()) {
    await files.remove(name, {
      // Root checks the native handle again after this synchronous assertion.
      // Refuse same-named replacements made since the tree was enumerated.
      assertBeforeMutation() {
        const current = lstatSync(join(files.rootReal, name), { bigint: true });
        if (!identity?.ino || current.dev !== identity.dev || current.ino !== identity.ino)
          throw new ApiError('permission_denied', 'entry changed during removal');
      },
    });
  }
}

export type SignMethod = 'GET' | 'PUT';

function payload(method: SignMethod, path: string, exp: number) {
  return `${method}\n${path}\n${exp}`;
}

export function signPath(key: Buffer, method: SignMethod, path: string, exp: number): string {
  return createHmac('sha256', key).update(payload(method, path, exp)).digest('base64url');
}

export function signedUrl(key: Buffer, method: SignMethod, path: string, ttlS: number, now = Date.now()): { url: string; expires_at: number } {
  const exp = Math.floor(now / 1000) + ttlS;
  const sig = signPath(key, method, path, exp);
  const encoded = path.split('/').map(encodeURIComponent).join('/');
  return { url: `/files${encoded.startsWith('/') ? '' : '/'}${encoded}?exp=${exp}&sig=${sig}`, expires_at: exp };
}

export function verifySignature(key: Buffer, method: SignMethod, path: string, exp: number, sig: string, now = Date.now()): boolean {
  if (!Number.isFinite(exp) || exp < Math.floor(now / 1000)) return false;
  const want = Buffer.from(signPath(key, method, path, exp));
  const got = Buffer.from(String(sig));
  return want.length === got.length && timingSafeEqual(want, got);
}

/** Parse a single HTTP byte range. Returns null when absent/unsatisfiable-as-full. */
export function parseRange(header: string | undefined, size: number): { start: number; end: number } | 'invalid' | null {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return null;
  let start: number, end: number;
  if (m[1] === '') {
    if (m[2] === '') return 'invalid';
    const n = parseInt(m[2], 10);
    if (n === 0) return 'invalid';
    start = Math.max(0, size - n); end = size - 1;
  } else {
    start = parseInt(m[1], 10);
    end = m[2] === '' ? size - 1 : Math.min(parseInt(m[2], 10), size - 1);
  }
  if (start > end || start >= size) return 'invalid';
  return { start, end };
}
