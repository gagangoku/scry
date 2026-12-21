import { DEFAULT_SETTINGS, SITES } from './config.js';

const $ = (id) => document.getElementById(id);

async function load() {
  const { settings: s } = await chrome.storage.local.get('settings');
  return { ...DEFAULT_SETTINGS, ...(s || {}), sites: { ...DEFAULT_SETTINGS.sites, ...((s && s.sites) || {}) } };
}

function status(text, kind = '') {
  $('status').textContent = text;
  $('status').className = `status ${kind}`;
}

async function init() {
  const s = await load();
  $('project').value = s.project;
  $('token').value = s.token;
  $('ingestUrl').value = s.ingestUrl;
  $('backfill').checked = s.backfill;
  for (const site of SITES) {
    const l = document.createElement('label');
    l.className = 'check';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.dataset.site = site.id;
    cb.checked = !!s.sites[site.id];
    l.append(cb, ` ${site.label} `, Object.assign(document.createElement('span'), { className: 'hint', textContent: `(${site.host})` }));
    $('sites').append(l);
  }
}

$('form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const btn = ev.submitter;
  const sites = {};
  for (const cb of document.querySelectorAll('[data-site]')) sites[cb.dataset.site] = cb.checked;
  const next = {
    project: $('project').value.trim(),
    token: $('token').value.trim(),
    ingestUrl: $('ingestUrl').value.trim() || DEFAULT_SETTINGS.ingestUrl,
    backfill: $('backfill').checked,
    sites,
  };
  let url;
  try { url = new URL(next.ingestUrl); } catch (_) { return status('The ingest URL is not a URL.', 'err'); }
  const local = /^(localhost|127\.0\.0\.1)$/.test(url.hostname);
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) return status('The ingest URL must use https.', 'err');
  // The extension can upload only to hosts that the person allowed.
  if (url.origin !== 'https://usescry.com') {
    const origins = [`${url.protocol}//${url.hostname}/*`];
    const granted = await chrome.permissions.request({ origins }).catch(() => false);
    if (!granted) return status(`Allow access to ${url.hostname} to upload there.`, 'err');
  }
  btn.disabled = true;
  status('Testing…');
  try {
    const r = await chrome.runtime.sendMessage({ type: 'scry:test', settings: next });
    if (!r || !r.ok) return status(`Not saved: ${(r && r.error) || 'no answer from the extension'}`, 'err');
    await chrome.storage.local.set({ settings: next });
    status('Saved. Connected to scry.', 'ok');
  } finally {
    btn.disabled = false;
  }
});

init();
