/** Keep at most `limit` bytes. At the boundary, wait for EOF or actual overflow. */
export async function readBounded(res: Response, limit: number): Promise<{ buf: Buffer; truncated: boolean }> {
  if (!res.body) return { buf: Buffer.alloc(0), truncated: false };
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return { buf: Buffer.concat(parts), truncated: false };
    if (!value.length) continue;
    const remaining = limit - size;
    if (value.length > remaining) {
      if (remaining > 0) parts.push(value.subarray(0, remaining));
      await reader.cancel().catch(() => undefined);
      return { buf: Buffer.concat(parts), truncated: true };
    }
    parts.push(value);
    size += value.length;
  }
}
