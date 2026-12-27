// KeyboardEvent.key names understood by Neb. Do not send media keys or
// composition events to an input backend as attempted desktop mutations.
export const viewerKeys = [
  'Enter', 'Tab', 'Backspace', 'Delete', 'Insert', 'Home', 'End', 'PageUp', 'PageDown',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  ...Array.from({ length: 12 }, (_, i) => 'F' + (i + 1)),
];

// Both servers serve this shell and the same two static assets. Credentials,
// device names and frame data are never interpolated into the page.
export function viewerHtml(relay: boolean, viewOnly = false) {
  const assets = relay ? '/desktop-assets' : '/static';
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Neb desktop</title><link rel="stylesheet" href="${assets}/native.css">
</head>
<body data-relay="${relay}" data-view-only="${viewOnly}" data-keys="${viewerKeys.join(' ')}">
<header>
  <div class="brand">
    <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2" y="3" width="20" height="14" rx="3"/><path d="M8 21h8m-4-4v4M7 12V8l5 4V8"/></svg>
    Neb
  </div>
  <h1 id="device">Desktop</h1>
  <span id="state">Connecting</span>
  <nav aria-label="Desktop controls">
    <button id="control" disabled aria-pressed="false">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m4 3 6 17 3-7 7-3Z"/></svg>
      <span>Enable control</span>
    </button>
    <button id="pause" title="Pause viewing" aria-label="Pause viewing" disabled>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14M16 5v14"/></svg>
    </button>
    <button id="fit" title="Show actual size" aria-label="Show actual size" aria-pressed="false" disabled>
      <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="m8 14 8-4m-3-1 3 1-1 3m-6-2-1 3 3 1"/></svg>
    </button>
    <button id="fullscreen" title="Full screen" aria-label="Full screen">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 4H4v5m11-5h5v5M4 15v5h5m6 0h5v-5"/></svg>
    </button>
  </nav>
</header>
<main>
  <div id="viewport" hidden><canvas id="screen" tabindex="-1" aria-label="Shared desktop" aria-describedby="status"></canvas></div>
  <section id="notice">
    <h2 id="title">Connecting to desktop…</h2>
    <p id="message"></p>
    ${relay ? '' : `<form id="login" method="get" action="/" hidden>
      <label for="token">Access token</label>
      <input id="token" type="password" name="token" autocomplete="current-password" required>
      <button type="submit">Open desktop</button>
    </form>`}
    <button id="retry" hidden>Reconnect</button>
  </section>
</main>
<footer>
  <span id="status" role="status">Checking the desktop session…</span>
  <span id="size"></span>
  ${relay ? '<a href="/#devices">Back to devices</a>' : '<a href="/api/v1/session">Session</a><a href="/api/v1/capabilities">Capabilities</a><a href="/api/docs">API docs</a>'}
</footer>
<script type="module" src="${assets}/native.js"></script>
</body></html>`;
}
