import { randomUUID } from 'node:crypto';
import { open, rename, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { root } from '@openclaw/fs-safe';

/** Publish a complete identity or fencing ledger while holding the connector lock. */
export async function writeDeviceState(path: string, content: string) {
  const parent = dirname(path);
  const dir = await root(parent, { mutationSymlinks: 'reject' });
  const name = `.neb-${randomUUID()}.tmp`;
  const temporary = join(parent, name);
  // create is exclusive. Verify private permissions (including the Windows
  // ACL) before writing any bytes. Never unlink a failed create's collision.
  await dir.create(name, content, { private: true, durable: 'file', mkdir: false });
  try {
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
  if (process.platform !== 'win32') {
    const directory = await open(parent, 'r');
    try { await directory.sync(); } finally { await directory.close(); }
  }
}
