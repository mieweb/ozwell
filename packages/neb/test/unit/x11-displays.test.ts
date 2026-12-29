import { describe, expect, it, vi } from 'vitest';
import type { XSession } from '../../src/x11/connection.js';
import { listDisplays } from '../../src/x11/displays.js';

type Reply = (error: Error | null, result?: unknown) => void;
const session = (randr: unknown) => ({ root: 42, width: 300, height: 80, ext: { randr } }) as XSession;

function randr(primary: number | 'missing' | 'error' = 3, outputs = [5, 4, 7, 2, 3]) {
  const resources = (_root: number, cb: Reply) => cb(null, { config_timestamp: 10, outputs });
  return {
    major_version: 1, minor_version: 3,
    GetScreenResources: vi.fn(resources), GetScreenResourcesCurrent: vi.fn(resources),
    GetOutputPrimary: primary === 'missing' ? undefined : vi.fn((_root: number, cb: Reply) =>
      primary === 'error' ? cb(new Error('primary unavailable')) : cb(null, primary)),
    // Output 5 has no CRTC and output 7 has a disabled CRTC.
    GetOutputInfo: (id: number, _ts: number, cb: Reply) => cb(null, { name: 'DP-' + id, crtc: id === 5 ? 0 : id + 100 }),
    GetCrtcInfo: (id: number, _ts: number, cb: Reply) => cb(null, {
      x: [104, 102, 103].indexOf(id) * 100, y: 0, width: id === 107 ? 0 : 100, height: 80,
    }),
  };
}

const order = async (rr: unknown) => (await listDisplays(session(rr))).map(d => [d.id, d.primary]);
const firstActive = [['4', true], ['2', false], ['3', false]];

describe('X11 display ordering', () => {
  it('moves the numeric RandR primary first and keeps the other active outputs in server order', async () => {
    const rr = randr();
    expect(await order(rr)).toEqual([['3', true], ['4', false], ['2', false]]);
    expect(rr.GetOutputPrimary).toHaveBeenCalledWith(42, expect.any(Function));
  });

  it.each(['missing', 'error', 0, 5, 7] as const)('uses the first active output when the primary is %s', async primary => {
    expect(await order(randr(primary))).toEqual(firstActive);
  });

  it('uses only RandR 1.2 requests on older servers even if the client exposes newer methods', async () => {
    const rr = { ...randr(), minor_version: 2 };
    expect(await order(rr)).toEqual(firstActive);
    expect(rr.GetScreenResources).toHaveBeenCalledWith(42, expect.any(Function));
    expect(rr.GetScreenResourcesCurrent).not.toHaveBeenCalled();
    expect(rr.GetOutputPrimary).not.toHaveBeenCalled();
  });

  it('falls back to the root geometry without RandR or any active outputs', async () => {
    for (const rr of [null, randr(5, [5, 7])]) {
      expect(await listDisplays(session(rr))).toEqual([{
        id: 'root', name: 'root', primary: true, scale: 1, bounds: { x: 0, y: 0, width: 300, height: 80 },
      }]);
    }
  });
});
