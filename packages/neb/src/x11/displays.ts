import type { XSession } from './connection.js';

export interface DisplayInfo {
  id: string;
  name: string;
  primary: boolean;
  bounds: { x: number; y: number; width: number; height: number };
  scale: number;
}

const p = <T>(fn: (cb: (err: unknown, res: T) => void) => void) =>
  new Promise<T>((resolve, reject) => fn((err, res) => (err ? reject(err) : resolve(res))));

export async function listDisplays(s: XSession): Promise<DisplayInfo[]> {
  const root: DisplayInfo = {
    id: 'root', name: 'root', primary: true, scale: 1,
    bounds: { x: 0, y: 0, width: s.width, height: s.height },
  };
  const rr = s.ext.randr;
  if (!rr) return [root];
  try {
    // node-x11 exposes the 1.3 methods even when the server negotiated 1.2.
    const supports13 = rr.major_version === undefined || rr.major_version > 1 ||
      (rr.major_version === 1 && rr.minor_version >= 3);
    const res: any = await p((cb) => supports13 && rr.GetScreenResourcesCurrent ? rr.GetScreenResourcesCurrent(s.root, cb) : rr.GetScreenResources(s.root, cb));
    const out: DisplayInfo[] = [];
    for (const output of res.outputs ?? []) {
      const info: any = await p((cb) => rr.GetOutputInfo(output, res.config_timestamp ?? 0, cb));
      if (!info.crtc) continue;
      const crtc: any = await p((cb) => rr.GetCrtcInfo(info.crtc, res.config_timestamp ?? 0, cb));
      if (!crtc.width || !crtc.height) continue;
      out.push({
        id: String(output), name: String(info.name ?? output), primary: false, scale: 1,
        bounds: { x: crtc.x, y: crtc.y, width: crtc.width, height: crtc.height },
      });
    }
    if (!out.length) return [root];
    // A primary can be unset, disconnected or unavailable on an older server.
    // Retain the first active output in that case, preserving all other order.
    const primary = supports13 && rr.GetOutputPrimary
      ? await p<number>(cb => rr.GetOutputPrimary(s.root, cb)).catch(() => 0) : 0;
    const index = out.findIndex(display => display.id === String(primary));
    if (index > 0) out.unshift(...out.splice(index, 1));
    out[0].primary = true;
    return out;
  } catch {
    return [root];
  }
}
