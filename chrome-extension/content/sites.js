// One adapter for each chat site. An adapter finds the conversation id and
// the messages of the open chat in the page. The sites change their markup
// often, so each one has a few selectors, and capture.js waits until the
// last answer stops changing before it sends it. Sets globalThis.scrySites.
//
// adapter = {
//   source, label, origin,
//   conversationId(): string | null   (null on a new chat with no id yet)
//   title(): string
//   turns(): [{ role: 'user' | 'assistant', text, id?, model? }] in page order
//            (id: the site's own message id, when the page has one)
//   streaming(): boolean              (the site is still writing an answer)
// }
(() => {
  const md = (el) => globalThis.scryMarkdown.toMarkdown(el);
  const txt = (el) => (el ? (el.innerText || el.textContent || '').replace(/ /g, ' ').trim() : '');
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  // The matches of sel that are not inside another match, in page order.
  const outermost = (sel) => $$(sel).filter((el) => !el.parentElement || !el.parentElement.closest(sel));
  const cleanTitle = (suffix) => document.title.replace(suffix, '').trim();

  // ---------- claude.ai ----------
  // URL: /chat/<uuid> (also /project/.../chat/<uuid> in some builds).
  // Prompts: [data-testid="user-message"]. Answers: .font-claude-response
  // (older builds: .font-claude-message). While it writes, the answer has an
  // ancestor with data-is-streaming="true".
  const claude = {
    source: 'claude.ai',
    label: 'Claude',
    origin: 'https://claude.ai',
    conversationId() {
      const m = location.pathname.match(/\/chat\/([0-9a-f-]{36})/i);
      return m ? m[1] : null;
    },
    title: () => cleanTitle(/\s*[-–|]\s*Claude\s*$/),
    turns() {
      const sel = '[data-testid="user-message"], .font-claude-response, .font-claude-message';
      return outermost(sel).map((el) => {
        if (el.matches('[data-testid="user-message"]')) return { role: 'user', text: txt(el) };
        // Leave out the collapsed thinking and tool-use summaries: they are
        // buttons and details blocks, which markdown.js skips.
        return { role: 'assistant', text: md(el) };
      });
    },
    streaming: () => !!$('[data-is-streaming="true"]'),
  };

  // ---------- ChatGPT ----------
  // URL: /c/<id>, /g/<gpt>/c/<id>. Each message has data-message-author-role
  // and data-message-id; answers have data-message-model-slug. While it
  // writes, the composer shows the stop button.
  const chatgpt = {
    source: 'chatgpt',
    label: 'ChatGPT',
    origin: location.hostname === 'chat.openai.com' ? 'https://chat.openai.com' : 'https://chatgpt.com',
    conversationId() {
      const m = location.pathname.match(/\/c\/([0-9a-f-]{20,})/i);
      return m ? m[1] : null;
    },
    title: () => cleanTitle(/^ChatGPT\s*[-–|]\s*|\s*[-–|]\s*ChatGPT\s*$/),
    turns() {
      return $$('[data-message-author-role="user"], [data-message-author-role="assistant"]').map((el) => {
        const role = el.getAttribute('data-message-author-role');
        if (role === 'user') {
          // The prompt is shown with white-space: pre-wrap, so its text
          // has the newlines that the person typed.
          const pre = $('.whitespace-pre-wrap', el);
          const text = pre ? pre.textContent.replace(/\u00a0/g, ' ').trim() : txt(el);
          return { role, id: el.getAttribute('data-message-id') || undefined, text };
        }
        const body = $('.markdown', el) || el;
        const model = el.getAttribute('data-message-model-slug') || undefined;
        return { role, id: el.getAttribute('data-message-id') || undefined, text: md(body), model };
      });
    },
    streaming: () => !!($('[data-testid="stop-button"]') || $('.result-streaming') || $('button[aria-label="Stop streaming"]')),
  };

  // ---------- Gemini ----------
  // URL: /app/<id>, /u/<n>/app/<id>, /gem/<gem>/<id>. Prompts are
  // <user-query> (text in .query-text), answers are <model-response> (text
  // in <message-content>). While it writes, the send button becomes a stop
  // button.
  const gemini = {
    source: 'gemini',
    label: 'Gemini',
    origin: 'https://gemini.google.com',
    conversationId() {
      const m = location.pathname.match(/\/(?:app|gem\/[^/]+)\/([0-9a-f]{8,})/i);
      return m ? m[1] : null;
    },
    title() {
      const sel = $('conversations-list .conversation.selected .conversation-title, [data-test-id="conversation"].selected, .selected .conversation-title');
      const t = txt(sel);
      return t || cleanTitle(/^Gemini\s*[-–|]?\s*|\s*[-–|]\s*Gemini\s*$/);
    },
    turns() {
      return outermost('user-query, model-response').map((el) => {
        if (el.tagName === 'USER-QUERY') {
          const lines = $$('.query-text-line', el);
          const text = lines.length ? lines.map(txt).join('\n') : txt($('.query-text', el) || el);
          return { role: 'user', text: text.replace(/^You said\s*/i, '') };
        }
        const body = $('message-content .markdown', el) || $('message-content', el) || el;
        return { role: 'assistant', text: md(body) };
      });
    },
    streaming: () => !!($('button.stop[aria-label], button[aria-label="Stop response"], .send-button.stop') ||
      $('model-response:last-of-type .pending, model-response:last-of-type [aria-busy="true"]')),
  };

  const byHost = {
    'claude.ai': claude,
    'chatgpt.com': chatgpt,
    'chat.openai.com': chatgpt,
    'gemini.google.com': gemini,
  };
  globalThis.scrySites = { current: () => byHost[location.hostname] || null };
})();
