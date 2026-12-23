'use strict';

// YM-memory 0.14 · Unified Offline KaTeX MathML + Pure-DOM Markdown Renderer
// Strictly avoids unsafe HTML sinks; NEVER caches fallback nodes when !window.katex.
(function (g) {
  const mathCache = new Map();

  function mk(tag, cls, txt) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (txt !== undefined && txt !== null) n.textContent = String(txt);
    return n;
  }

  function renderMath(tex, display) {
    const source = String(tex ?? '').replace(/\\slash\b/g, '/').trim();
    const key = (display ? 'd:' : 'i:') + source;
    if (mathCache.has(key)) return mathCache.get(key).cloneNode(true);

    if (typeof window !== 'undefined' && window.katex && typeof window.katex.renderToString === 'function') {
      try {
        const rendered = window.katex.renderToString(source, {
          displayMode: Boolean(display),
          output: 'mathml',
          throwOnError: false,
          strict: false,
          trust: false,
        });
        const parsed = new DOMParser().parseFromString(rendered, 'text/html');
        parsed.body.querySelectorAll('annotation').forEach((a) => a.remove());
        const mathNode = parsed.body.querySelector('math') || parsed.body.firstElementChild;
        if (mathNode) {
          const wrap = mk(display ? 'div' : 'span', display ? 'ym-math-block' : 'ym-math-inline');
          wrap.appendChild(document.importNode(mathNode, true));
          // Cache ONLY verified KaTeX output
          mathCache.set(key, wrap);
          return wrap.cloneNode(true);
        }
      } catch (_err) {
        // Fall through to uncached literal code fallback
      }
    }
    return mk(display ? 'pre' : 'code', display ? 'ym-code-block' : 'ym-mono', source);
  }

  function appendLinksOrText(parent, text) {
    const str = String(text ?? '');
    const linkRe = /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g;
    let last = 0;
    let m;
    while ((m = linkRe.exec(str))) {
      if (m.index > last) parent.appendChild(document.createTextNode(str.slice(last, m.index)));
      const a = document.createElement('a');
      a.textContent = m[1];
      a.href = m[2];
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.style.color = 'var(--ym-link)';
      parent.appendChild(a);
      last = m.index + m[0].length;
    }
    if (last < str.length) parent.appendChild(document.createTextNode(str.slice(last)));
  }

  // Inline $$...$$, \[...\], \(...\), and currency-safe $...$
  function appendInlineMath(parent, text) {
    const str = String(text ?? '');
    let i = 0;
    let plainStart = 0;
    const flush = (end) => {
      if (end > plainStart) appendLinksOrText(parent, str.slice(plainStart, end));
    };

    while (i < str.length) {
      if (str[i] === '$' && str[i + 1] === '$') {
        const close = str.indexOf('$$', i + 2);
        if (close > i + 2 && close - (i + 2) <= 600) {
          flush(i);
          parent.appendChild(renderMath(str.slice(i + 2, close), false));
          i = close + 2;
          plainStart = i;
          continue;
        }
      }
      if (str[i] === '\\' && str[i + 1] === '(') {
        const close = str.indexOf('\\)', i + 2);
        if (close > i + 2 && close - (i + 2) <= 480) {
          flush(i);
          parent.appendChild(renderMath(str.slice(i + 2, close), false));
          i = close + 2;
          plainStart = i;
          continue;
        }
      }
      if (str[i] === '\\' && str[i + 1] === '[') {
        const close = str.indexOf('\\]', i + 2);
        if (close > i + 2 && close - (i + 2) <= 600) {
          flush(i);
          parent.appendChild(renderMath(str.slice(i + 2, close), false));
          i = close + 2;
          plainStart = i;
          continue;
        }
      }
      if (str[i] === '$' && (i === 0 || str[i - 1] !== '\\')) {
        const nextCh = str[i + 1];
        if (nextCh && !/\s/.test(nextCh) && nextCh !== '$') {
          let close = -1;
          for (let j = i + 1; j < str.length && j - (i + 1) <= 480; j++) {
            if (str[j] === '\n') break;
            if (str[j] === '$' && str[j - 1] !== '\\') {
              close = j;
              break;
            }
          }
          if (close > i + 1) {
            const candidate = str.slice(i + 1, close);
            const prevCh = candidate[candidate.length - 1];
            const isBareNumber = /^[\d.,]+$/.test(candidate) && candidate.length > 1;
            const looksLikePriceRange = !/[\\=<>^_+\-*/()]/.test(candidate) && /^\d+(?:[.,]\d+)?\s*(?:[-–—]|to|至|到)/i.test(candidate);
            const hasEdgeSpace = /\s/.test(prevCh);
            const trailingDigit = /[\d.]/.test(str[close + 1] || '');
            if (!hasEdgeSpace && !isBareNumber && !looksLikePriceRange && !trailingDigit) {
              flush(i);
              parent.appendChild(renderMath(candidate, false));
              i = close + 1;
              plainStart = i;
              continue;
            }
          }
        }
      }
      i++;
    }
    flush(str.length);
  }

  function appendInlineRich(parent, text) {
    const str = String(text ?? '');
    let i = 0;
    let plainStart = 0;
    const flush = (end) => {
      if (end > plainStart) appendInlineMath(parent, str.slice(plainStart, end));
    };

    while (i < str.length) {
      // Atomic inline code span (never splits inner * or $)
      if (str[i] === '`') {
        let close = -1;
        for (let j = i + 1; j < str.length; j++) {
          if (str[j] === '\n') break;
          if (str[j] === '`') { close = j; break; }
        }
        if (close > i + 1) {
          flush(i);
          parent.appendChild(mk('code', '', str.slice(i + 1, close)));
          i = close + 1;
          plainStart = i;
          continue;
        }
      }
      // Bold span **...** with nested backtick-safe scan & recursive inline rich rendering
      if (str[i] === '*' && str[i + 1] === '*') {
        let close = -1;
        let inCode = false;
        for (let j = i + 2; j < str.length; j++) {
          const ch = str[j];
          if (ch === '\n') break;
          if (ch === '`') {
            inCode = !inCode;
            continue;
          }
          if (!inCode && ch === '*' && str[j + 1] === '*') {
            if (j > i + 2) close = j;
            break;
          }
        }
        if (close > i + 2) {
          flush(i);
          const strong = mk('strong');
          appendInlineRich(strong, str.slice(i + 2, close));
          parent.appendChild(strong);
          i = close + 2;
          plainStart = i;
          continue;
        }
      }
      i++;
    }
    flush(str.length);
  }

  function richSpan(text, cls) {
    const s = mk('span', cls);
    appendInlineRich(s, text);
    return s;
  }

  function richBlock(tag, text, cls) {
    const n = mk(tag, cls);
    appendInlineRich(n, text);
    return n;
  }

  function parsePipeRow(line) {
    const inner = line.trim().replace(/^\|/, '').replace(/\|$/, '');
    const cells = [];
    let cur = '';
    let inMath = false;
    let inCode = false;
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i];
      if (ch === '\\' && inner[i + 1] === '|') { cur += '|'; i++; continue; }
      if (ch === '`' && inner[i - 1] !== '\\') { inCode = !inCode; cur += ch; continue; }
      if (!inCode && ch === '$' && inner[i - 1] !== '\\') { inMath = !inMath; cur += ch; continue; }
      if (ch === '|' && !inMath && !inCode) { cells.push(cur.trim()); cur = ''; continue; }
      cur += ch;
    }
    cells.push(cur.trim());
    return cells;
  }

  function renderRichBody(markdown) {
    const wrap = mk('div', 'ym-md');
    const lines = String(markdown ?? '').split(/\r?\n/);
    let list = null;
    let listTag = null;
    let codeBlock = null;
    const flushList = () => { if (list) { wrap.appendChild(list); list = null; listTag = null; } };
    const flushCode = () => { if (codeBlock) { wrap.appendChild(codeBlock); codeBlock = null; } };

    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx].replace(/\s+$/, '');
      if (/^```/.test(line)) {
        if (codeBlock) { flushCode(); continue; }
        flushList();
        codeBlock = mk('pre', 'ym-code-block', '');
        continue;
      }
      if (codeBlock) {
        codeBlock.textContent += (codeBlock.textContent ? '\n' : '') + line;
        continue;
      }
      if (!line.trim()) { flushList(); continue; }

      const mathOpen = /^\s*(\$\$|\\\[)\s*(.*)$/.exec(line);
      if (mathOpen) {
        const closeRe = mathOpen[1] === '$$' ? /^(.*?)\$\$\s*$/ : /^(.*?)\\\]\s*$/;
        let body = mathOpen[2];
        const closeInline = closeRe.exec(body);
        let closed = Boolean(closeInline);
        if (closeInline) {
          body = closeInline[1];
        } else {
          const startIdx = idx;
          while (idx + 1 < lines.length) {
            const nextLine = lines[++idx].replace(/\s+$/, '');
            const endHit = closeRe.exec(nextLine);
            if (endHit) {
              body += '\n' + endHit[1];
              closed = true;
              break;
            }
            body += '\n' + nextLine;
          }
          if (!closed) idx = startIdx;
        }
        if (closed && body.trim()) {
          flushList();
          wrap.appendChild(renderMath(body.trim(), true));
          continue;
        }
      }

      if (/^\|.+\|\s*$/.test(line) && idx + 1 < lines.length && /^\|[\s:|-]+\|\s*$/.test(lines[idx + 1].trim())) {
        flushList();
        const headers = parsePipeRow(line);
        idx += 2;
        const rows = [];
        while (idx < lines.length && /^\|.+\|\s*$/.test(lines[idx].trim())) {
          rows.push(parsePipeRow(lines[idx].trim()));
          idx++;
        }
        idx--;
        const tbl = mk('table', 'ym-tbl');
        const thead = mk('thead');
        const htr = mk('tr');
        for (const h of headers) {
          const th = mk('th');
          appendInlineRich(th, h);
          htr.appendChild(th);
        }
        thead.appendChild(htr);
        tbl.appendChild(thead);
        const tbody = mk('tbody');
        for (const r of rows) {
          const tr = mk('tr');
          for (const c of r) {
            const td = mk('td');
            appendInlineRich(td, c);
            tr.appendChild(td);
          }
          tbody.appendChild(tr);
        }
        tbl.appendChild(tbody);
        const holder = mk('div', 'ym-tbl-wrap');
        holder.appendChild(tbl);
        wrap.appendChild(holder);
        continue;
      }

      if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
        flushList();
        wrap.appendChild(mk('hr', 'ym-hr'));
        continue;
      }

      const heading = /^(#{1,6})\s+(.*)$/.exec(line);
      if (heading) {
        flushList();
        const hEl = mk(heading[1].length <= 2 ? 'h4' : 'h5');
        appendInlineRich(hEl, heading[2]);
        wrap.appendChild(hEl);
        continue;
      }

      const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
      if (bullet) {
        if (listTag !== 'ul') { flushList(); list = mk('ul'); listTag = 'ul'; }
        const li = mk('li');
        appendInlineRich(li, bullet[1]);
        list.appendChild(li);
        continue;
      }

      const numbered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
      if (numbered) {
        if (listTag !== 'ol') { flushList(); list = mk('ol'); listTag = 'ol'; }
        const li = mk('li');
        appendInlineRich(li, numbered[1]);
        list.appendChild(li);
        continue;
      }

      flushList();
      const p = mk('p');
      appendInlineRich(p, line);
      wrap.appendChild(p);
    }
    flushCode();
    flushList();
    return wrap;
  }

  g.ymRenderMath = renderMath;
  g.ymAppendInlineMath = appendInlineMath;
  g.ymRichSpan = richSpan;
  g.ymRichBlock = richBlock;
  g.ymRenderRichBody = renderRichBody;
})(typeof window !== 'undefined' ? window : globalThis);
