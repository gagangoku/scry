// Watches the open chat and sends each finished prompt and answer to the
// service worker (background.js), which encrypts it and uploads it to scry.
//
// A prompt is sent as soon as it is on the page. An answer is sent when the
// site has stopped writing it and its text has not changed for STABLE_MS.
// Each message gets a key: the site's message id when there is one, else its
// role, a hash of its text and its count among equal messages before it. The
// service worker keeps the keys it has sent, so a reload, a second tab or a
// scroll that renders old messages again never sends a message twice. An
// edited prompt or a regenerated answer has new text, so it is sent as a new
// line.
(() => {
  const site = globalThis.scrySites && globalThis.scrySites.current();
  if (!site) return;

  const STABLE_MS = 2500;
  const SCAN_MS = 800;

  // cyrb53: a fast 53-bit string hash. Only for keys, not for security.
  function hash(str) {
    let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
    for (let i = 0; i < str.length; i++) {
      const ch = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
  }

  let last = { conv: null, text: '', changedAt: 0 };
  let lastSent = '';
  let alive = true;

  function scan() {
    if (!alive) return;
    let conv, turns;
    try {
      conv = site.conversationId();
      if (!conv) return;
      turns = site.turns().filter((t) => t.text && t.text.trim());
    } catch (err) {
      console.debug('[scry] scan failed', err);
      return;
    }
    if (!turns.length) return;

    // Hold back the answer that is still being written.
    const tail = turns[turns.length - 1];
    const now = Date.now();
    if (last.conv !== conv || last.text !== tail.text) last = { conv, text: tail.text, changedAt: now };
    if (tail.role === 'assistant' && (site.streaming() || now - last.changedAt < STABLE_MS)) turns.pop();
    if (!turns.length) return;

    const seen = new Map();
    const out = turns.map((t) => {
      const base = `${t.role}:${hash(t.text)}`;
      const n = (seen.get(base) || 0) + 1;
      seen.set(base, n);
      return {
        key: t.id ? `${t.role}:id:${t.id}` : `${base}:${n}`,
        role: t.role,
        text: t.text,
        ...(t.model ? { model: t.model } : {}),
      };
    });
    const sig = conv + '|' + out.map((t) => t.key).join(',');
    if (sig === lastSent) return;

    const msg = {
      type: 'scry:turns',
      source: site.source,
      conversationId: conv,
      title: site.title(),
      url: site.origin + location.pathname,
      turns: out,
    };
    try {
      chrome.runtime.sendMessage(msg).then((r) => {
        if (r && r.ok) lastSent = sig;
      }, () => {});
    } catch (_) {
      // The extension was reloaded or removed: this script is orphaned.
      alive = false;
      observer.disconnect();
    }
  }

  let timer = null;
  const schedule = () => {
    if (timer === null) timer = setTimeout(() => { timer = null; scan(); }, SCAN_MS);
  };
  const observer = new MutationObserver(schedule);
  observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['data-is-streaming', 'aria-label', 'class'] });
  // The page can stop changing while an answer is still within STABLE_MS,
  // and the URL changes without a mutation on some navigations.
  setInterval(() => { if (alive) schedule(); }, 2000);
  schedule();
})();
