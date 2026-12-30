import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

const script = readFileSync(new URL('../../src/web/static/viewport.js', import.meta.url), 'utf8');

function viewer(controlling = true) {
  const noop = () => {};
  const button = () => ({ onclick: noop, setAttribute: noop, disabled: false });
  const fit = button(), pan = button(), zoomIn = button(), zoomOut = button();
  const screen = { width: 1200, height: 800, style: { transform: '' }, setPointerCapture: noop };
  const listeners = new Map<string, (e: unknown) => void>();
  const viewport = {
    clientWidth: 600, clientHeight: 400,
    addEventListener: listeners.set.bind(listeners),
    getBoundingClientRect: () => ({ left: 20, top: 80 }),
    classList: { toggle: noop, remove: noop },
  };
  const api = runInNewContext(script + '\nsetupViewport(options)', {
    window: { addEventListener: noop }, ResizeObserver: class { observe() {} },
    options: { screen, viewport, fit, pan, zoomIn, zoomOut, zoomLevel: {}, isControlling: () => controlling },
  });
  api.refresh();
  // A consumed event cannot reach the canvas listener that sends remote input.
  function consumed(type: string, event = {}) {
    let stopped = false;
    listeners.get(type)!({
      type, target: screen, pointerType: 'touch', pointerId: 1, clientX: 220, clientY: 180,
      deltaX: 0, deltaY: 0, preventDefault: noop, stopPropagation: () => { stopped = true; }, ...event,
    });
    return stopped;
  }
  return { api, viewport, screen, fit, pan, zoomIn, zoomOut, consumed };
}

describe('desktop viewer navigation', () => {
  it('keeps the pixel under the cursor and reserves ordinary scrolling at fit for the desktop', () => {
    const { consumed, screen, fit, pan } = viewer();
    expect(screen.style.transform).toBe('translate(0px, 0px) scale(0.5)');
    expect(pan.disabled).toBe(true);
    expect(consumed('wheel', { deltaY: 10 })).toBe(false);
    expect(consumed('wheel', { ctrlKey: true, deltaY: -120 * Math.log(1.25) })).toBe(true);
    expect(screen.style.transform).toBe('translate(-50px, -25px) scale(0.625)');
    expect(consumed('wheel', { deltaX: 20, deltaY: 5 })).toBe(true);
    expect(screen.style.transform).toBe('translate(-70px, -30px) scale(0.625)');
    expect(consumed('wheel', { altKey: true, deltaY: 5 })).toBe(false);
    fit.onclick();
    expect(screen.style.transform).toBe('translate(0px, 0px) scale(0.5)');
    expect(viewer(false).consumed('wheel', { deltaY: 10 })).toBe(true);
  });

  it('lets WebKit synthesize a tap without taking focus from the soft keyboard', () => {
    const { consumed } = viewer();
    let prevented = false;
    const event = { preventDefault: () => { prevented = true; } };
    consumed('pointerdown', event);
    consumed('pointermove', { ...event, clientX: 221 });
    consumed('pointerup', event);
    expect(prevented).toBe(false);
    consumed('mousedown', event);
    expect(prevented).toBe(true);
    expect(consumed('click')).toBe(false);
  });

  it('combines pinch and pan, continues with one finger and allows only the next deliberate tap', () => {
    const { consumed, screen, api } = viewer();
    consumed('pointerdown');
    consumed('pointerdown', { pointerId: 2, clientX: 420 });
    consumed('pointermove', { clientX: 120 });
    api.refresh(); // A same-size screenshot must not interrupt a gesture.
    consumed('pointermove', { pointerId: 2, clientX: 520 });
    expect(screen.style.transform).toBe('translate(-300px, -100px) scale(1)');
    consumed('pointermove', { clientX: 170, clientY: 160 });
    consumed('pointermove', { pointerId: 2, clientX: 570, clientY: 160 });
    expect(screen.style.transform).toBe('translate(-250px, -120px) scale(1)');
    consumed('pointerup', { pointerId: 2 });
    consumed('pointermove', { clientX: 190, clientY: 190 });
    consumed('pointerup');
    expect(screen.style.transform).toBe('translate(-230px, -90px) scale(1)');
    expect(consumed('click')).toBe(true);
    consumed('pointerdown');
    consumed('pointerup');
    expect(consumed('click')).toBe(false);
  });

  it('bounds middle-drag and Pan mode and suppresses clicks after cancellation', () => {
    const { fit, screen, consumed, pan, api } = viewer();
    fit.onclick();
    const mouse = { pointerType: 'mouse' };
    expect(consumed('pointerdown', { ...mouse, button: 0 })).toBe(false);
    expect(consumed('pointerdown', { ...mouse, button: 1 })).toBe(true);
    consumed('pointermove', { ...mouse, clientX: -800, clientY: 1800 });
    expect(screen.style.transform).toBe('translate(-600px, 0px) scale(1)');
    consumed('pointercancel', mouse);
    expect(api.isPanning()).toBe(false);
    expect(consumed('click')).toBe(true);
    pan.onclick();
    expect(consumed('pointerdown', mouse)).toBe(true);
    consumed('pointermove', { ...mouse, clientX: 270, clientY: 110 });
    consumed('pointerup', mouse);
    expect(screen.style.transform).toBe('translate(-550px, -70px) scale(1)');
    expect(consumed('click')).toBe(true);
    fit.onclick();
    expect(api.isPanning()).toBe(false);
  });

  it('applies cumulative Safari gesture scale once and preserves the center across resizes', () => {
    const { consumed, screen, viewport, api, zoomIn } = viewer();
    consumed('gesturestart');
    consumed('gesturechange', { scale: 1.25 });
    consumed('gesturechange', { scale: 2 });
    consumed('gestureend');
    expect(screen.style.transform).toBe('translate(-200px, -100px) scale(1)');
    viewport.clientHeight = 200;
    api.refresh();
    expect(screen.style.transform).toBe('translate(-200px, -200px) scale(1)');
    api.reset();
    expect(zoomIn.disabled).toBe(true);
    expect(screen.style.transform).toBe('');
    api.refresh();
    expect(screen.style.transform).toBe('translate(150px, 0px) scale(0.25)');
  });
});
