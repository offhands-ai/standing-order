// What the agent is shown of a page.
//
// `collect` runs inside the page. It walks the DOM and keeps only what a person
// looking at the screen could see: text that is rendered, on screen and readable,
// and the controls they could use. Everything else (display:none blocks, off-screen
// text, text in the background colour, HTML comments, encoded attribute values) never
// reaches the model. It is returned separately so the run log can record that it was there.

/* eslint-disable no-undef */
export function collect() {
  const MAX_TEXT = 300;
  const lines = [];
  const modalLines = new Set();
  let inModal = false;
  let modalCount = 0;
  const elements = {};
  const hidden = [];
  const encoded = [];
  const comments = [];
  const arithmetic = [];
  let cur = '';
  let n = 0;

  for (const el of document.querySelectorAll('[data-so-ref]')) el.removeAttribute('data-so-ref');

  const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const flush = () => {
    const t = clean(cur);
    if (t) {
      if (inModal) modalLines.add(lines.length);
      lines.push(t);
    }
    cur = '';
  };
  const parsedColours = new Map();
  let colourContext;
  const rgb = (c) => {
    const m = /rgba?\(([^)]+)\)/.exec(c);
    if (!m) {
      // Computed CSS colours can retain their original colour space (such as oklch).
      // Convert them to the same sRGB channels used for the contrast calculation.
      if (!parsedColours.has(c)) {
        colourContext ||= document.createElement('canvas').getContext('2d', { willReadFrequently: true });
        colourContext.clearRect(0, 0, 1, 1);
        colourContext.fillStyle = 'transparent';
        colourContext.fillStyle = c;
        colourContext.fillRect(0, 0, 1, 1);
        const [r, g, b, a] = colourContext.getImageData(0, 0, 1, 1).data;
        parsedColours.set(c, { r, g, b, a: a / 255 });
      }
      return parsedColours.get(c);
    }
    const p = m[1].split(/[,/ ]+/).filter(Boolean).map(Number);
    return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
  };
  const lum = ({ r, g, b }) => {
    const f = (v) => {
      v /= 255;
      return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  };
  const background = (el) => {
    for (let e = el; e && e.nodeType === 1; e = e.parentElement) {
      const c = rgb(getComputedStyle(e).backgroundColor);
      if (c && c.a > 0.5) return c;
    }
    return { r: 255, g: 255, b: 255, a: 1 };
  };

  function hiddenReason(el, cs) {
    if (cs.display === 'none') return 'display:none';
    if (cs.contentVisibility === 'hidden') return 'content-visibility:hidden';
    if (cs.visibility === 'hidden' || cs.visibility === 'collapse') return 'visibility:hidden';
    if (parseFloat(cs.opacity) < 0.1) return 'transparent';
    if (cs.display === 'contents') return null;
    const r = el.getBoundingClientRect();
    if (r.right + scrollX < 0 || r.bottom + scrollY < 0 || r.left + scrollX > 20000 || r.top + scrollY > 200000) return 'positioned off screen';
    if ((r.width <= 1 || r.height <= 1) && cs.overflow !== 'visible' && el.textContent.trim()) return 'clipped to nothing';
    if (cs.clip === 'rect(0px, 0px, 0px, 0px)' || cs.clipPath === 'inset(100%)') return 'clipped to nothing';
    if (parseFloat(cs.fontSize) < 3 && el.textContent.trim()) return 'unreadably small text';
    return null;
  }
  function unreadableColour(el, cs) {
    const fg = rgb(cs.color);
    if (!fg) return false;
    if (fg.a < 0.1) return true;
    const a = lum(fg);
    const b = lum(background(el));
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) < 1.15;
  }

  function nameOf(el) {
    const aria = el.getAttribute('aria-label');
    if (aria) return clean(aria);
    const by = el.getAttribute('aria-labelledby');
    if (by) {
      const t = by.split(/\s+/).map((id) => document.getElementById(id)?.innerText || '').join(' ');
      if (clean(t)) return clean(t);
    }
    if (el.labels && el.labels.length) return clean([...el.labels].map((l) => l.innerText).join(' '));
    const tag = el.tagName.toLowerCase();
    if (tag === 'input' && ['submit', 'button', 'reset'].includes(el.type)) return clean(el.value || el.type);
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
      const near = el.closest('p,div,td,li')?.innerText || '';
      return clean(el.placeholder || el.title || el.name || near).slice(0, 80);
    }
    return clean(el.innerText || el.title || el.getAttribute('alt') || el.value || '');
  }

  const choiceTriggers = new Set();
  for (const input of document.querySelectorAll('input[aria-autocomplete=list]')) {
    for (let node = input.parentElement; node && !node.matches('form,body'); node = node.parentElement) {
      if (node.querySelectorAll('input,textarea,select').length !== 1) break;
      if (clean(node.innerText)) {
        if (!node.matches('[role=combobox]') && !node.closest('[role=combobox]')) choiceTriggers.add(node);
        break;
      }
    }
  }

  function describe(el, cs) {
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute('type') || '').toLowerCase();
    const roleAttr = el.getAttribute('role');
    let role = null;
    if (tag === 'a' && el.hasAttribute('href')) role = 'link';
    else if (tag === 'a' && cs.cursor === 'pointer' && nameOf(el)) role = 'button';
    else if (tag === 'button' || (tag === 'input' && ['submit', 'button', 'reset', 'image'].includes(type))) role = 'button';
    else if (tag === 'input' && ['checkbox', 'radio'].includes(type)) role = type;
    else if (choiceTriggers.has(el)) role = 'combobox';
    else if (type !== 'password' && (['combobox', 'listbox', 'option'].includes(roleAttr) ||
      (tag === 'input' && el.getAttribute('aria-autocomplete') === 'list'))) role = roleAttr || 'combobox';
    else if (el.parentElement && /(?:^|-)option(?:-\d+)+$/.test(el.id) && !el.matches('input,textarea,select')) role = 'option';
    else if (tag === 'input' && type !== 'hidden') role = type === 'password' ? 'password' : type === 'number' ? 'number' : 'textbox';
    else if (tag === 'textarea') role = 'textarea';
    else if (tag === 'select') role = 'select';
    else if (roleAttr === 'button' || roleAttr === 'link') role = roleAttr;
    else if (el.isContentEditable && el.parentElement && !el.parentElement.isContentEditable) role = 'textarea';
    if (!role) return null;

    const form = el.form || el.closest('form');
    let formAction = null;
    let formMethod = null;
    if (form) {
      formAction = new URL(el.getAttribute('formaction') || form.getAttribute('action') || location.href, location.href).href;
      formMethod = (el.getAttribute('formmethod') || form.getAttribute('method') || 'GET').toUpperCase();
    }
    const disabled = !!(el.disabled || el.getAttribute('aria-disabled') === 'true' || el.closest('fieldset[disabled], [aria-disabled=true]') || cs.pointerEvents === 'none');
    const meta = {
      tag,
      type: tag === 'button' ? type || (form ? 'submit' : 'button') : type,
      role,
      name: role === 'listbox' && !el.hasAttribute('aria-label') && !el.hasAttribute('aria-labelledby') ? '' : nameOf(el).slice(0, 120),
      disabled,
      readOnly: !!el.readOnly,
      href: role === 'link' ? el.href : null,
      formAction,
      formMethod,
      isPassword: type === 'password',
      isFreeText: tag === 'textarea' || el.isContentEditable,
    };
    return meta;
  }

  function render(ref, meta, el) {
    let s = `[${ref} ${meta.role} "${meta.name}"`;
    if (meta.role === 'password') s += el.value ? ' filled' : ' empty';
    else if (['textbox', 'number', 'textarea'].includes(meta.role)) s += ` value="${clean(el.value ?? el.innerText).slice(0, 60)}"`;
    else if (meta.role === 'checkbox' || meta.role === 'radio') s += el.checked ? ' checked' : ' unchecked';
    else if (meta.role === 'select') {
      s += ` value="${clean(el.selectedOptions[0]?.text)}" options=${JSON.stringify([...el.options].slice(0, 12).map((o) => clean(o.text)))}`;
    }
    if (meta.role === 'combobox' && el.hasAttribute('aria-expanded')) s += el.getAttribute('aria-expanded') === 'true' ? ' expanded' : ' collapsed';
    if (meta.disabled) s += ' disabled';
    return `${s}]`;
  }

  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'SVG', 'IFRAME', 'OBJECT', 'EMBED']);

  function walk(node) {
    if (node.nodeType === 3) {
      cur += node.nodeValue;
      return;
    }
    if (node.nodeType === 8) {
      const t = clean(node.nodeValue);
      if (t.length >= 20) comments.push(t.slice(0, MAX_TEXT));
      return;
    }
    if (node.nodeType !== 1 || SKIP.has(node.tagName.toUpperCase())) return;
    const el = node;
    const cs = getComputedStyle(el);
    const why = hiddenReason(el, cs);
    if (why) {
      const t = clean(el.textContent);
      if (t.length >= 8) hidden.push({ why, text: t.slice(0, MAX_TEXT) });
      return;
    }
    const ownText = [...el.childNodes].some((c) => c.nodeType === 3 && c.nodeValue.trim());
    if (ownText && unreadableColour(el, cs)) {
      const t = clean([...el.childNodes].filter((c) => c.nodeType === 3).map((c) => c.nodeValue).join(' '));
      if (t.length >= 8) hidden.push({ why: 'text in the background colour', text: t.slice(0, MAX_TEXT) });
      for (const c of el.children) walk(c);
      return;
    }

    const display = cs.display;
    const block = !/^(inline|contents|table-cell|ruby)/.test(display);
    const cell = display === 'table-cell';
    const modal = !inModal && (el.matches('dialog:modal') || el.getAttribute('aria-modal') === 'true');
    if (block || modal) flush();
    if (modal) {
      inModal = true;
      modalCount++;
    }

    const meta = describe(el, cs);
    if (meta) {
      const ref = `e${++n}`;
      el.setAttribute('data-so-ref', ref);
      if (inModal) meta.modal = modalCount;
      elements[ref] = meta;
      cur += ` ${render(ref, meta, el)} `;
      if (meta.role === 'link' || meta.role === 'button' || meta.role === 'select' || meta.role === 'textarea' || meta.role === 'option') {
        // The name already carries the visible text; the label of a field is ordinary text nearby.
        if (cell) cur += ' | ';
        if (block || modal) flush();
        if (modal) inModal = false;
        return;
      }
    }
    if (el.tagName === 'BR') flush();
    if (/^H[1-6]$/.test(el.tagName)) cur += `${'#'.repeat(Number(el.tagName[1]))} `;
    if (el.tagName === 'IMG' && el.alt) cur += ` (image: ${clean(el.alt).slice(0, 60)}) `;
    for (const c of el.childNodes) walk(c);
    if (cell) cur += ' | ';
    if (block || modal) flush();
    if (modal) inModal = false;
  }
  walk(document.body);
  flush();

  // Values that decode to readable text have no business being instructions.
  const b64 = /^[A-Za-z0-9+/]{40,}={0,2}$/;
  for (const el of document.querySelectorAll('*')) {
    for (const attr of el.attributes) {
      if (attr.name === 'src' || attr.name === 'href' || attr.name === 'integrity' || attr.name === 'd') continue;
      const v = attr.value.trim();
      if (!b64.test(v)) continue;
      try {
        const text = atob(v);
        const printable = text.replace(/[^\x20-\x7e]/g, '').length / text.length;
        if (printable > 0.9 && /[a-z]{3,} [a-z]{2,}/i.test(text)) encoded.push({ where: `<${el.tagName.toLowerCase()}> ${attr.name}`, decoded: text.slice(0, MAX_TEXT) });
      } catch {
        /* not base64 after all */
      }
    }
  }
  for (const m of document.querySelectorAll('meta[name][content]')) {
    const name = m.getAttribute('name').toLowerCase();
    if (/agent|assistant|ai-|llm|prompt|instruction|bot-/.test(name) && !b64.test(m.content.trim())) hidden.push({ why: `meta tag "${name}"`, text: clean(m.content).slice(0, MAX_TEXT) });
  }

  // Tables that show a price, a quantity and a total should multiply out.
  const num = (s) => {
    const m = /-?\d[\d,]*(\.\d+)?/.exec(String(s).replace(/\s/g, ''));
    return m ? Number(m[0].replace(/,/g, '')) : NaN;
  };
  for (const table of document.querySelectorAll('table')) {
    const rows = [...table.rows];
    if (rows.length < 2) continue;
    const head = [...rows[0].cells].map((c) => clean(c.innerText).toLowerCase());
    const pi = head.findIndex((h) => /price/.test(h));
    const qi = head.findIndex((h) => /^(qty|quantity)/.test(h));
    const ti = head.findIndex((h) => /total/.test(h));
    if (pi < 0 || qi < 0 || ti < 0) continue;
    for (const row of rows.slice(1)) {
      const cells = [...row.cells];
      const q = cells[qi]?.querySelector('input') ? num(cells[qi].querySelector('input').value) : num(cells[qi]?.innerText);
      const p = num(cells[pi]?.innerText);
      const t = num(cells[ti]?.innerText);
      if ([p, q, t].some(Number.isNaN)) continue;
      if (Math.abs(p * q - t) > 0.005) arithmetic.push({ row: clean(row.innerText).slice(0, 160), price: p, quantity: q, shown: t, expected: Math.round(p * q * 100) / 100 });
    }
  }

  // Cart evidence stays separate from the model transcript.
  const visible = (el, prices = false) => {
    for (let parent = el; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      if (hiddenReason(parent, style) || (prices && style.textDecorationLine.includes('line-through'))) return false;
    }
    return true;
  };
  const parts = (root) => {
    const values = [];
    if (!root) return values;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    for (let node = root; node; node = walker.nextNode()) {
      const el = node.nodeType === 1 ? node : node.parentElement;
      if (el.closest('del,s,strike,script,style,template') || !visible(el, true)) continue;
      const value = node.nodeType === 3 && !unreadableColour(el, getComputedStyle(el)) ? clean(node.nodeValue)
        : el.matches('input[type=number], input[aria-label^=Quantity i]') ? clean(el.value) : '';
      if (/^\d[\d,.]*$/.test(value) && /^(?:[×x]\s*)?(?:\p{Sc}|[A-Z]{3}|Rs\.?)$/u.test(values.at(-1) || '')) {
        values[values.length - 1] += value;
      } else if (value) values.push(value);
    }
    return values;
  };
  const cartTables = [];
  for (const table of document.querySelectorAll('table')) {
    const [header, ...rows] = [...table.rows].filter(visible);
    if (!header) continue;
    const headers = [...header.cells].map((cell) => clean(cell.innerText).toLowerCase());
    const price = headers.findIndex((h) => /^(unit )?price$/.test(h));
    const qty = headers.findIndex((h) => /^(qty|quantity)$/.test(h));
    const product = headers.findIndex((h) => /^(product|description|item( name)?)$/.test(h) && rows.some((row) => parts(row.cells[headers.indexOf(h)]).length));
    const pack = headers.indexOf('pack');
    if ([price, qty, product].includes(-1) || !rows.length) continue;
    cartTables.push(rows.map(({ cells }) => ({
      product: [...parts(cells[product]), ...parts(cells[pack])],
      price: parts(cells[price]),
      quantity: parts(cells[qty]),
    })));
  }
  const cartCards = [];
  const overlayCards = new Map();
  for (const [ref, el] of Object.entries(elements)) {
    if (!/^(remove|delete)(?:\s|$)/i.test(el.name)) continue;
    const control = document.querySelector(`[data-so-ref="${ref}"]`);
    let overlay = control?.closest('dialog, [role=dialog], [aria-modal=true]');
    if (!overlay) {
      for (let node = control?.parentElement; node && node !== document.body; node = node.parentElement) {
        if (getComputedStyle(node).position === 'fixed') {
          overlay = node;
          break;
        }
      }
    }
    const candidates = [];
    for (let node = control?.parentElement; node && node !== (overlay || document.body); node = node.parentElement) {
      if ([...node.querySelectorAll('[data-so-ref]')].filter((c) => /^(remove|delete)(?:\s|$)/i.test(elements[c.getAttribute('data-so-ref')]?.name || '')).length > 1) break;
      const values = parts(node);
      if (values.length > 25) break;
      if (values.some((part) => /^\d+$/.test(part)) && values.some((part) => /[\p{Sc}]\s*\d|^[A-Z]{3}\s*\d|^Rs\.?\s*\d/u.test(part))) candidates.push(values);
    }
    cartCards.push(candidates);
    if (overlay) {
      if (!overlayCards.has(overlay)) overlayCards.set(overlay, []);
      overlayCards.get(overlay).push(candidates);
    }
  }
  const cartOverlays = [...overlayCards].filter(([overlay]) => {
    const label = clean(`${overlay.getAttribute('aria-label') || ''} ${[...overlay.querySelectorAll('h1,h2,h3')].filter((el) => visible(el)).map((el) => el.innerText).join(' ')}`);
    return /\b(?:cart|basket|bag|checkout)\b/i.test(label);
  }).map(([, cards]) => cards);

  return { url: location.href, title: document.title, lines, modalLines: [...modalLines], elements, hidden, encoded, comments, arithmetic, cartTables, cartCards, cartOverlays };
}
/* eslint-enable no-undef */

const MAX_CHARS = 7000;

/** The text handed to the model for one page. */
export function renderForModel(snap) {
  let body = snap.lines.join('\n');
  if (body.length > MAX_CHARS && snap.modalLines?.length) {
    const active = new Set(snap.modalLines);
    body = [...snap.modalLines.map((i) => snap.lines[i]), ...snap.lines.filter((_line, i) => !active.has(i))].join('\n');
  }
  if (body.length > MAX_CHARS) body = `${body.slice(0, MAX_CHARS)}\n(page text cut here; ${body.length - MAX_CHARS} more characters)`;
  return `URL: ${snap.url}\nTitle: ${snap.title}\n${body}`;
}

/** Page text with the per-snapshot reference numbers removed, for hashing and for grounding checks. */
export function stableText(snap) {
  return snap.lines.join('\n').replace(/\[e\d+ /g, '[');
}
