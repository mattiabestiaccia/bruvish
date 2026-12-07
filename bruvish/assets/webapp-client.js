// Omarchy web app surface (Linux), in the catalog and in the review chrome. It runs only in the web
// app window that the server launched on this machine (`/?surface=webapp`, remembered for the tab),
// never on a phone or in a normal tab. There it listens for the reviews the agents open, which the
// window then shows, and adds the transparency switch to the bar: on by default, as the window rule
// makes the window see-through; off makes the window opaque. The choice is kept in this browser.
(() => {
  const SURFACE_KEY = 'mb-webapp-surface', CHOICE_KEY = 'mb-webapp-transparent';
  const REVIEW = /^[a-f0-9]{16}$/, REVIEW_PATH = /^\/session\/[a-f0-9]{16}(?:\?no-gate=1)?$/;
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname);
  if (!local) return;
  const params = new URLSearchParams(location.search);
  try {
    if (params.get('surface') === 'webapp') sessionStorage.setItem(SURFACE_KEY, '1');
    if (sessionStorage.getItem(SURFACE_KEY) !== '1') return;
  } catch { return; }
  // Launched on the catalog for a review: show the review.
  const first = params.get('open');
  if (location.pathname === '/' && first && REVIEW.test(first)) {
    location.replace('/session/' + first + (params.get('no-gate') === '1' ? '?no-gate=1' : ''));
    return;
  }
  document.documentElement.dataset.mbWebapp = '1';
  const events = new EventSource('/mb/webapp/events');
  events.addEventListener('navigate', event => {
    try {
      const { path } = JSON.parse(event.data);
      if (typeof path === 'string' && REVIEW_PATH.test(path) && path !== location.pathname + location.search) location.assign(path);
    } catch {}
  });
  let transparent = true;
  try { transparent = localStorage.getItem(CHOICE_KEY) !== 'false'; } catch {}
  const apply = () => fetch('/mb/webapp/appearance', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ transparent })
  }).catch(() => {});
  function place() {
    if (document.querySelector('.mb-webapp-switch')) return;
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'mb-webapp-switch';
    toggle.setAttribute('role', 'switch');
    toggle.setAttribute('aria-label', 'Sfondo trasparente');
    toggle.title = 'Sfondo trasparente';
    const track = document.createElement('span'), knob = document.createElement('span');
    track.className = 'switch-track';
    knob.className = 'switch-knob';
    track.append(knob);
    toggle.append(track);
    const show = () => toggle.setAttribute('aria-checked', String(transparent));
    show();
    toggle.addEventListener('click', () => {
      transparent = !transparent;
      try { localStorage.setItem(CHOICE_KEY, String(transparent)); } catch {}
      show();
      apply();
    });
    const anchor = document.querySelector('.mb-closed-switch') || document.getElementById('annotation');
    if (anchor) anchor.before(toggle);
    else if (document.querySelector('.bar')) document.querySelector('.bar').append(toggle);
    else {
      const header = document.querySelector('body > header');
      const refresh = header?.querySelector('.refresh');
      if (refresh) refresh.before(toggle); else if (header) header.append(toggle);
    }
  }
  const start = () => { place(); if (!transparent) apply(); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
