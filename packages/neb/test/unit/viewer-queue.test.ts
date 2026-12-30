import { readFileSync } from 'node:fs';
import { setImmediate as flush } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

const script = ['keyboard.js', 'native.js'].map(file =>
  readFileSync(new URL('../../src/web/static/' + file, import.meta.url), 'utf8')).join('\n');

// Run the shipped browser code with a manually advanced clock. The fake relay
// keeps the same three-frame window as Orchestrator and never remaps clicks.
function viewer(holdOpen = false, backend = 'macos') {
  const calls: string[] = [];
  const clicks: { sequence: number; x: number; screenshot_id: string }[] = [];
  const scrolls: { x: number; y: number; dy: number }[] = [];
  const history: string[] = [];
  const keys: { action: string; text?: string; keys?: string[]; key?: string }[] = [];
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
      return Response.json({ viewer: 'v' + opens, control: true, backend });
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
    if (action === 'input' && body.kind === 'keyboard') {
      keys.push(body.event);
      return Response.json({ ok: true });
    }
    if (action !== 'input' || !history.includes(body.event.screenshot_id))
      return Response.json({ error: { message: 'stale frame' } }, { status: 409 });
    const { x, y, dy, screenshot_id } = body.event;
    if (body.event.action === 'scroll') scrolls.push({ x, y, dy });
    else clicks.push({ sequence: body.sequence, x, screenshot_id });
    now += 480;
    return Response.json({ ok: true });
  }

  const noop = () => {};
  let active: string;
  function element(id: string) {
    const listeners = new Map<string, (event?: unknown) => void>();
    return {
      value: '', hidden: false, onclick: noop, focus: () => { active = id; },
      setAttribute: noop, querySelector: () => ({}), querySelectorAll: () => [],
      addEventListener: listeners.set.bind(listeners),
      emit: (name: string, event?: unknown) => listeners.get(name)!(event),
      getContext: () => ({ drawImage: () => { paints++; } }),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
    };
  }
  const elements = new Map<string, ReturnType<typeof element>>();
  function el(id: string) {
    if (!elements.has(id)) elements.set(id, element(id));
    return elements.get(id)!;
  }
  const buttons = { control: el('control'), pause: el('pause'), retry: el('retry') };
  const document = {
    ...el('document'),
    body: { dataset: { relay: 'true', keys: 'Enter ArrowLeft' }, classList: { toggle: noop, add: noop, remove: noop } },
    getElementById: el,
  };
  runInNewContext(script, {
    document, window: el('window'), navigator: { platform: 'MacIntel' }, location: { pathname: '/desktop' }, fetch, AbortSignal,
    setupViewport: () => ({ refresh: noop, reset: noop }),
    performance: { now: () => now }, createImageBitmap: async () => ({ width: 100, height: 100, close: noop }),
    setTimeout: (callback: () => void) => { next = callback; }, clearTimeout: () => { next = undefined; },
  });

  return {
    calls, clicks, scrolls, buttons, keys, el, opened, released, paints: () => paints, active: () => active,
    click: (x: number) => el('screen').emit('click', { clientX: x, clientY: 5 }),
    key: (key: string, extra = {}) => document.emit('keydown', {
      key, target: el(active), getModifierState: () => false, preventDefault: noop, ...extra,
    }),
    paste: (text: string) => el('keyboardInput').emit('paste', {
      clipboardData: { getData: (format: string) => format === 'text/plain' ? text : 'wrong format' }, preventDefault: noop,
    }),
    hide() {
      document.hidden = true;
      document.emit('visibilitychange');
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

  it('only combines queued scrolls at the same point on the desktop', async () => {
    const tab = viewer();
    await flush();
    tab.buttons.control.onclick();
    tab.click(1); // Hold the queue while the first input is in flight.
    for (const [x, y] of [[10, 20], [10, 20], [75, 20], [75, 80]]) {
      tab.el('screen').emit('wheel', { clientX: x, clientY: y, deltaX: 0, deltaY: 45, preventDefault() {} });
    }
    await flush();
    for (let step = 0; step < 5 && tab.scrolls.length < 3; step++) await tab.step();
    expect(tab.scrolls).toEqual([
      { x: 10, y: 20, dy: 2 }, { x: 75, y: 20, dy: 1 }, { x: 75, y: 80, dy: 1 },
    ]);
  });
});

describe('desktop viewer keyboard', () => {
  it('releases control on Escape during composition and drops queued and uncommitted input', async () => {
    const tab = viewer();
    await flush();
    tab.buttons.control.onclick();
    tab.el('keyboard').onclick();
    tab.key('Enter');
    tab.key('ArrowLeft');
    const input = tab.el('keyboardInput');
    input.emit('compositionstart');
    input.value = 'ni';
    tab.key('Escape', { isComposing: true, keyCode: 229 });
    expect(tab.el('keys').hidden).toBe(true);
    expect(input.value).toBe('');
    expect(tab.active()).toBe('screen');
    input.emit('compositionend', { data: '你' });
    tab.key('x');
    await flush();
    await tab.step();
    expect(tab.keys).toEqual([{ action: 'press', key: 'Enter' }]);
  });

  it.each(['macos', 'windows', 'x11'])('routes physical keys and remote clipboard shortcuts on %s', async backend => {
    const tab = viewer(false, backend);
    await flush();
    tab.paste('blocked');
    tab.buttons.control.onclick();
    expect(tab.active()).toBe('screen');
    tab.key('H', { shiftKey: true });
    tab.key('ArrowLeft', { shiftKey: true });
    tab.key('x', { metaKey: true });
    tab.el('keyboard').onclick();
    expect(tab.active()).toBe('keyboardInput');
    tab.el('copy').onclick();
    tab.el('paste').onclick();
    tab.key('Enter');
    await flush();
    for (let i = 0; i < 5; i++) await tab.step();
    const mod = backend === 'macos' ? 'super' : 'ctrl';
    expect(tab.keys).toEqual([
      { action: 'type', text: 'H' }, { action: 'hotkey', keys: ['shift', 'ArrowLeft'] },
      ...['x', 'c', 'v'].map(key => ({ action: 'hotkey', keys: [mod, key] })),
      { action: 'press', key: 'Enter' },
    ]);
    tab.key('Escape');
    expect(tab.active()).toBe('screen');
    tab.key(' ');
    tab.paste('ignored after release');
    await flush();
    expect(tab.keys).toHaveLength(6);
  });

  it('sends committed input once and keeps the native paste event available', async () => {
    const tab = viewer();
    await flush();
    tab.buttons.control.onclick();
    tab.el('keyboard').onclick();
    const input = tab.el('keyboardInput');
    input.emit('compositionstart');
    input.value = 'n';
    input.emit('input', { isComposing: true });
    tab.key('n', { isComposing: true });
    expect(tab.keys).toEqual([]);
    input.emit('compositionend', { data: '你' });
    input.value = '好';
    input.emit('input', { inputType: 'insertText' });
    tab.key('v', { metaKey: true, preventDefault: () => { throw Error('paste intercepted'); } });
    tab.paste('!');
    input.emit('beforeinput', { cancelable: true, inputType: 'deleteContentBackward', preventDefault() {} });
    await flush();
    await tab.step();
    await tab.step();
    expect(input.value).toBe('');
    expect(tab.keys).toEqual([
      { action: 'type', text: '你' }, { action: 'type', text: '好!' }, { action: 'press', key: 'Backspace' },
    ]);
  });

  it('keeps Unicode intact and limits even coalesced text to one native typing batch', async () => {
    const tab = viewer();
    await flush();
    tab.buttons.control.onclick();
    tab.el('keyboard').onclick();
    const text = 'a'.repeat(127) + '🦉'.repeat(260);
    const input = tab.el('keyboardInput');
    tab.key('z');
    input.value = 'z';
    input.emit('input', { inputType: 'insertText' });
    tab.paste(text);
    input.value = '!';
    input.emit('input', { inputType: 'insertText' });
    await flush();
    for (let i = 0; i < Math.ceil(text.length / 128); i++) await tab.step();
    expect(tab.keys.map(k => k.text).join('')).toBe('z' + text + '!');
    expect(tab.keys.every(k => k.text!.length <= 128 && !/[\uD800-\uDBFF]$/.test(k.text!))).toBe(true);
  });

  it('reviews multiline text locally, and discards unsent text and queued keys on blur', async () => {
    const tab = viewer();
    await flush();
    tab.buttons.control.onclick();
    tab.el('keyboard').onclick();
    tab.paste('first\r\nsecond\tline');
    const draft = tab.el('textDraft');
    expect(tab.active()).toBe('textDraft');
    expect(draft.value).toBe('first\nsecond\tline');
    tab.key('x');
    expect(tab.keys).toEqual([]);
    tab.el('sendText').onclick();
    tab.key('ArrowLeft');
    tab.paste('a'.repeat(2049));
    expect(tab.el('review').hidden).toBe(false);
    tab.el('window').emit('blur');
    expect(draft.value).toBe('');
    expect(tab.el('keys').hidden).toBe(true);
    await flush();
    await tab.step();
    expect(tab.keys).toEqual([{ action: 'type', text: 'first\nsecond\tline' }]);
  });
});
