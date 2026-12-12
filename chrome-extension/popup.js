import { DEFAULT_SETTINGS, SITES } from './config.js';

const $ = (id) => document.getElementById(id);

function ago(t) {
  if (!t) return 'never';
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(t).toLocaleDateString();
}

function row(label, value, cls = '') {
  const tr = document.createElement('tr');
  const a = document.createElement('td');
  const b = document.createElement('td');
  a.textContent = label;
  b.textContent = value;
  if (cls) b.className = cls;
  tr.append(a, b);
  return tr;
}

async function render() {
  const { settings: raw, stats } = await chrome.storage.local.get(['settings', 'stats']);
  const s = { ...DEFAULT_SETTINGS, ...(raw || {}), sites: { ...DEFAULT_SETTINGS.sites, ...((raw && raw.sites) || {}) } };
  const st = stats || { sent: {}, queued: 0 };
  const ready = !!(s.project && s.token.includes('.'));
  $('state').textContent = !ready ? 'Not set up' : st.lastError ? 'Error' : 'On';
  $('state').className = `status ${!ready || st.lastError ? 'err' : 'ok'}`;
  const t = $('counts');
  t.replaceChildren();
  if (ready) t.append(row('Project', s.project, 'mono'));
  for (const site of SITES) {
    t.append(row(site.label, s.sites[site.id] ? `${st.sent[site.id] || 0} saved` : 'off', s.sites[site.id] ? '' : 'muted'));
  }
  t.append(row('Waiting to upload', String(st.queued || 0)));
  t.append(row('Last upload', ago(st.lastOkAt), 'muted'));
  $('error').hidden = !st.lastError;
  $('error').textContent = st.lastError || '';
  $('retry').hidden = !st.lastError && !st.queued;
}

$('settings').onclick = () => chrome.runtime.openOptionsPage();
$('retry').onclick = async () => {
  $('retry').disabled = true;
  try { await chrome.runtime.sendMessage({ type: 'scry:flush' }); } finally { $('retry').disabled = false; }
  render();
};
chrome.storage.onChanged.addListener(render);
render();
