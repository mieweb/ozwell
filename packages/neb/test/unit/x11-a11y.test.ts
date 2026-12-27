import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { A11y, mapRole } from '../../src/a11y/atspi.js';

describe('X11 accessibility', () => {
  it('reports accessibility unavailable for a stale D-Bus session address', async () => {
    vi.stubEnv('AT_SPI_BUS_ADDRESS', undefined);
    vi.stubEnv('DBUS_SESSION_BUS_ADDRESS', 'unix:path=/nonexistent/ozwell-test/dbus');
    const a11y = new A11y('auto', pino({ enabled: false }));
    try {
      expect(await a11y.capability()).toMatchObject({ available: false });
    } finally {
      vi.unstubAllEnvs();
      await a11y.close();
    }
  });

  it('distinguishes editable text fields from read-only text', () => {
    expect(mapRole('text', ['editable', 'single_line'])).toBe('text_field');
    expect(mapRole('text', ['read_only'])).toBe('text');
  });
});
