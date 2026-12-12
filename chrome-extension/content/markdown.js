// HTML to Markdown, for the rendered answers of the chat sites. Scry renders
// a response as Markdown, so code blocks, lists, tables and links keep their
// shape. Buttons, icons and hidden labels (Copy, Edit, the language badge of
// a code block) are left out. Sets globalThis.scryMarkdown.
(() => {
  const SKIP = new Set(['BUTTON', 'SVG', 'svg', 'STYLE', 'SCRIPT', 'NOSCRIPT', 'TEMPLATE', 'IMG', 'TEXTAREA', 'INPUT', 'SELECT', 'MAT-ICON', 'CANVAS']);
  const BLOCK = new Set(['P', 'DIV', 'SECTION', 'ARTICLE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'UL', 'OL', 'LI', 'PRE', 'BLOCKQUOTE', 'TABLE', 'HR', 'FIGURE', 'DETAILS']);

  function hidden(el) {
    if (el.getAttribute('aria-hidden') === 'true' || el.hidden) return true;
    const cls = typeof el.className === 'string' ? el.className : '';
    return /(^|\s)(sr-only|visually-hidden|cdk-visually-hidden)(\s|$)/.test(cls);
  }

  // The language of a code block, from a class like language-js or lang-js.
  function codeLang(pre) {
    const code = pre.querySelector('code') || pre;
    const m = (code.className || '').match(/(?:language|lang)-([\w+#.-]+)/);
    return m ? m[1] : '';
  }

  function codeText(pre) {
    const code = pre.querySelector('code');
    return (code || pre).textContent.replace(/\n$/, '');
  }

  function fence(text) {
    const runs = text.match(/`{3,}/g) || [];
    const n = Math.max(3, ...runs.map((r) => r.length + 1));
    return '`'.repeat(n);
  }

  function inline(node) {
    let out = '';
    for (const c of node.childNodes) out += convert(c, { inline: true });
    return out;
  }

  function table(el) {
    const rows = [...el.querySelectorAll('tr')].map((tr) =>
      [...tr.children].map((td) => inline(td).replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim()));
    if (!rows.length) return '';
    const width = Math.max(...rows.map((r) => r.length));
    const line = (r) => `| ${Array.from({ length: width }, (_, i) => r[i] || '').join(' | ')} |`;
    return ['', line(rows[0]), `| ${Array(width).fill('---').join(' | ')} |`, ...rows.slice(1).map(line), ''].join('\n');
  }

  function list(el, depth) {
    const ordered = el.tagName === 'OL';
    let n = Number(el.getAttribute('start')) || 1;
    const items = [];
    for (const li of el.children) {
      if (li.tagName !== 'LI') continue;
      const marker = ordered ? `${n++}. ` : '- ';
      const pad = ' '.repeat(marker.length);
      let body = '';
      for (const c of li.childNodes) {
        if (c.nodeType === 1 && (c.tagName === 'UL' || c.tagName === 'OL')) body += '\n' + list(c, depth + 1);
        else body += convert(c, {});
      }
      body = body.replace(/^\n+|\n+$/g, '').replace(/\n{3,}/g, '\n\n');
      items.push(marker + body.split('\n').map((l, i) => (i === 0 || l === '' ? l : pad + l)).join('\n'));
    }
    return items.join('\n');
  }

  function convert(node, ctx) {
    if (node.nodeType === 3) {
      const t = node.nodeValue;
      return ctx.inline ? t.replace(/\s+/g, ' ') : t.replace(/\s+/g, ' ');
    }
    if (node.nodeType !== 1) return '';
    const el = node;
    const tag = el.tagName;
    if (SKIP.has(tag) || hidden(el)) return '';
    switch (tag) {
      case 'BR': return '  \n';
      case 'HR': return '\n\n---\n\n';
      case 'H1': case 'H2': case 'H3': case 'H4': case 'H5': case 'H6':
        return `\n\n${'#'.repeat(Number(tag[1]))} ${inline(el).trim()}\n\n`;
      case 'STRONG': case 'B': { const t = inline(el); return t.trim() ? `**${t.trim()}**` : t; }
      case 'EM': case 'I': { const t = inline(el); return t.trim() ? `*${t.trim()}*` : t; }
      case 'DEL': case 'S': { const t = inline(el); return t.trim() ? `~~${t.trim()}~~` : t; }
      case 'CODE': {
        if (el.closest('pre')) return el.textContent;
        const t = el.textContent;
        const tick = t.includes('`') ? '``' : '`';
        return `${tick}${t}${tick}`;
      }
      case 'PRE': {
        const text = codeText(el);
        const f = fence(text);
        return `\n\n${f}${codeLang(el)}\n${text}\n${f}\n\n`;
      }
      case 'A': {
        const t = inline(el).trim();
        const href = el.getAttribute('href') || '';
        if (!/^https?:/i.test(href)) return t;
        return t ? `[${t}](${href})` : href;
      }
      case 'UL': case 'OL': return `\n\n${list(el, 0)}\n\n`;
      case 'BLOCKQUOTE': {
        const t = blocks(el).trim();
        return `\n\n${t.split('\n').map((l) => `> ${l}`).join('\n')}\n\n`;
      }
      case 'TABLE': return `\n${table(el)}\n`;
      default: {
        const t = blocks(el);
        return BLOCK.has(tag) ? `\n\n${t}\n\n` : t;
      }
    }
  }

  function blocks(el) {
    let out = '';
    for (const c of el.childNodes) out += convert(c, {});
    return out;
  }

  // Markdown of an element. Blank lines between blocks, no trailing spaces
  // except the two of a <br>.
  function toMarkdown(el) {
    if (!el) return '';
    return blocks(el)
      .replace(/[ \t]+\n/g, (m) => (m.startsWith('  ') && m.length === 3 ? m : '\n'))
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  globalThis.scryMarkdown = { toMarkdown };
})();
