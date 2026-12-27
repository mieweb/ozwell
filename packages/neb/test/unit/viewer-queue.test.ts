import { readFileSync } from 'node:fs';
import { setImmediate as flush } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

const script = readFileSync(new URL('../../src/web/static/native.js', import.meta.url), 'utf8');

// Run the shipped browser code with a manually advanced clock. The fake relay
// keeps the same three-frame window as Orchestrator and never remaps clicks.
function viewer(holdOpen = false) {
  const calls: string[] = [];
  const clicks: { sequence: number; x: number; screenshot_id: string }[] = [];
  const history: string[] = [];
  let now = 1, frames = 0, opens = 0, paints = 0;
  let next: (() => void) | undefined;
  let opened!: () => void, released!: () => void;
  const openGate = new Promise<void>(resolve => { opened = resolve; });
  const releaseGate = new Promise<void>(resolve => { released = resolve; });

  async function fetch(url: string, options: { body: string }) {
    const action = url.split('/').at(-1)!;
    const body = JSON.parse(options.body);
    calls.push(action);
    if (action === 'open') {
      if (++opens === 1 && holdOpen) await openGate;
      return Response.json({ viewer: 'v' + opens, control: true });
    }
    if (action === 'release') {
      await releaseGate;
      return Response.json({ closed: true });
    }
    if (action === 'frame') {
      history.unshift('frame-' + ++frames);
      history.splice(3);
      return new Response('image', { headers: { 'x-screenshot-id': history[0] } });
    }
    if (action !== 'input' || !history.includes(body.event.screenshot_id))
      return Response.json({ error: { message: 'stale frame' } }, { status: 409 });
    const { x, screenshot_id } = body.event;
    clicks.push({ sequence: body.sequence, x, screenshot_id });
    now += 480;
    return Response.json({ ok: true });
  }

  const noop = () => {};
  const listeners = new Map<string, (event?: unknown) => void>();
  function element() {
    return {
      onclick: noop, focus: noop, setAttribute: noop, querySelector: () => ({}),
      addEventListener: listeners.set.bind(listeners),
      getContext: () => ({ drawImage: () => { paints++; } }),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
    };
  }
  const buttons = { control: element(), pause: element(), retry: element() };
  const document = {
    hidden: false, addEventListener: listeners.set.bind(listeners),
    body: { dataset: { relay: 'true', keys: '' }, classList: { toggle: noop, add: noop, remove: noop } },
    getElementById: (id: keyof typeof buttons) => buttons[id] ?? element(),
  };
  runInNewContext(script, {
    document, window: element(), location: { pathname: '/desktop' }, fetch, AbortSignal,
    performance: { now: () => now }, createImageBitmap: async () => ({ width: 100, height: 100, close: noop }),
    setTimeout: (callback: () => void) => { next = callback; }, clearTimeout: () => { next = undefined; },
  });

  return {
    calls, clicks, buttons, opened, released, paints: () => paints,
    click: (x: number) => listeners.get('click')!({ clientX: x, clientY: 5 }),
    hide() {
      document.hidden = true;
      listeners.get('visibilitychange')!();
      document.hidden = false;
    },
    async step() {
      expect(next).toBeDefined();
      next!();
      await flush();
    },
  };
}

describe('desktop viewer scheduling', () => {
  it('delivers queued clicks exactly once on their original frame even with slow input', async () => {
    const tab = viewer();
    await flush();
    tab.buttons.control.onclick();
    for (let x = 0; x < 8; x++) tab.click(x);
    await flush();
    for (let step = 0; step < 16 && tab.clicks.length < 8; step++) await tab.step();
    expect(tab.clicks).toEqual(Array.from({ length: 8 }, (_, x) => ({
      sequence: x + 1, x, screenshot_id: 'frame-1',
    })));
    expect(tab.paints()).toBe(2);
    await tab.step();
    expect(tab.paints()).toBe(3);
  });

  it('waits for an interrupted open and its release before resuming', async () => {
    const tab = viewer(true);
    await flush();
    tab.hide();
    tab.buttons.retry.onclick();
    await flush();
    expect(tab.calls).toEqual(['open']);
    tab.opened();
    await flush();
    expect(tab.calls).toEqual(['open', 'release']);
    expect(tab.paints()).toBe(0);
    tab.released();
    await flush();
    expect(tab.calls).toEqual(['open', 'release', 'open', 'frame']);
    expect(tab.paints()).toBe(1);
  });
});
