// The offline driver: a stand-in for the language model that needs no API key.
//
// It implements the same interface as the real adapters and gets exactly the same
// page text and tools, but it picks the next tool call with fixed rules instead of
// a model. It exists so that the whole pipeline (browser, gate, approval, log,
// kill switch) can be run and tested by anyone, for free and deterministically.
// It is not the agent: it only copes with shop layouts similar to the sandbox's.
// The gate and all the checks in workflow.js treat it exactly like a model.

import { unitsFromPack, mismatch, norm } from '../agent/compare.js';

const CONTROL = /\[(e\d+) (\w+) "([^"]*)"([^\]]*)\]/g;
const PRICE = /£\d[\d,]*\.\d\d/g;
const HAS_PRICE = /£\d[\d,]*\.\d\d/;
const HAS_CONTROL = /\[e\d+ /;
const PACK = /\b(box|pack|case|bag|roll|reams?|each|single)\b|\d ?k?g\b/i;
const NAV = /^(home|cart|basket|orders?|your orders|sign in|log ?in|next page)\b/i;

function parsePage(messages) {
  let text = '';
  for (let i = messages.length - 1; i >= 0 && !text; i--) {
    const m = /<page>\n([\s\S]*)\n<\/page>/.exec(messages[i].content || '');
    if (m) text = m[1];
  }
  const all = text.split('\n');
  const url = (all[0] || '').replace(/^URL: /, '');
  const title = (all[1] || '').replace(/^Title: /, '');
  const lines = all.slice(2);
  const controls = [];
  lines.forEach((line, i) => {
    for (const m of line.matchAll(CONTROL)) {
      controls.push({ ref: m[1], role: m[2], name: m[3], line: i, disabled: / disabled$/.test(m[4]), value: (/value="([^"]*)"/.exec(m[4]) || [])[1], empty: / empty/.test(m[4]) });
    }
  });
  return { url, title, lines, controls, text: lines.join('\n') };
}

/** Listings on a page: table rows that carry a price, and heading-led blocks that carry one. */
function listings(page) {
  const out = [];
  let heading = '';
  let block = null;
  const close = () => {
    if (block && !block.rows) {
      const priceLine = block.lines.find((l) => HAS_PRICE.test(l.text) && !HAS_CONTROL.test(l.text));
      const packLine = block.lines.find((l) => PACK.test(l.text) && !HAS_PRICE.test(l.text) && !HAS_CONTROL.test(l.text));
      if (priceLine && packLine) {
        const idx = new Set(block.lines.map((l) => l.i));
        const joined = block.lines.map((l) => l.text).join(' ');
        out.push({
          title: block.title,
          pack: packLine.text.split(' · ')[0].trim(),
          packText: packLine.text,
          priceText: priceLine.text.match(PRICE)[0],
          inStock: !/out of stock|unavailable|sold out/i.test(joined),
          controls: page.controls.filter((c) => idx.has(c.line)),
        });
      }
    }
    block = null;
  };
  page.lines.forEach((text, i) => {
    const h = /^(#+) (.*)$/.exec(text);
    if (h) {
      close();
      heading = h[2].trim();
      block = { title: heading, lines: [], rows: 0 };
      return;
    }
    const prices = text.match(PRICE);
    if (prices && text.includes(' | ')) {
      const cells = text.split(/\s*\|\s*/).map((c) => c.trim()).filter(Boolean);
      const isStock = (c) => /^(in stock|out of stock|available|unavailable)$/i.test(c);
      const plain = cells.filter((c) => !c.match(PRICE) && !isStock(c) && !/^\[e\d+ /.test(c));
      const pack = plain.find((c) => PACK.test(c)) || '';
      const title = plain.find((c) => c !== pack) || heading;
      out.push({ title, pack, packText: pack, priceText: prices[0], inStock: !/out of stock|unavailable|sold out/i.test(text), controls: page.controls.filter((c) => c.line === i) });
      if (block) block.rows++;
      return;
    }
    if (block) block.lines.push({ i, text });
  });
  close();
  return out;
}

const call = (name, args) => ({ toolCall: { name, args }, text: '', usage: { input: 0, output: 0 } });
const amounts = (s) => (s.match(PRICE) || []).map((a) => Number(a.replace(/[£,]/g, '')));

export { parsePage, listings };
export class RulesModel {
  constructor() {
    this.name = 'rules/offline';
    this.secrets = [];
    this.memory = new WeakMap();
  }

  async step({ messages, hint }) {
    if (!this.memory.has(hint)) this.memory.set(hint, { retries: 0, visited: new Set(), recorded: new Set() });
    const st = this.memory.get(hint);
    const page = parsePage(messages);
    const last = messages[messages.length - 1];
    const lastReply = last.role === 'tool' ? String(last.content).split('\n')[0] : '';

    // A consent dialog in the way: take the most private choice.
    const consent = page.controls.find((c) => c.role === 'button' && /essential only|reject|decline|necessary only/i.test(c.name));
    if (consent && /cookies?/i.test(page.text)) return call('click', { ref: consent.ref });

    // An error page: load it again, a few times at most.
    if (/\b(5\d\d|error|temporarily unavailable|try again)\b/i.test(`${page.title} ${page.lines.find((l) => l.startsWith('#')) || ''}`)) {
      if (st.retries++ < 3) return call('goto', { url: page.url });
      return call('give_up', { reason: `the page keeps failing: ${page.title}` });
    }

    // An action that failed is not treated as done.
    if (/^That did not work/.test(lastReply)) {
      st.failures = (st.failures || 0) + 1;
      st.added = false;
      if (st.failures > 2) return call('give_up', { reason: lastReply.slice(0, 200) });
    }

    switch (hint.kind) {
      case 'sign_in':
        return this.signIn(st, page);
      case 'find_offers':
        return this.findOffers(st, page, hint.item);
      case 'read_listing':
        return this.record(st, page, hint.item, listings(page)) || call('done', { summary: st.recorded.size ? 'read the listing' : 'this page does not show that product' });
      case 'add_line':
        return this.addLine(st, page, hint.line, lastReply);
      case 'checkout':
        return this.checkout(st, page, hint.plan, lastReply);
      default:
        return call('give_up', { reason: `the offline driver has no rules for a ${hint.kind} goal` });
    }
  }

  signIn(st, page) {
    const pw = page.controls.find((c) => c.role === 'password');
    if (!pw) {
      if (st.submitted) return call('done', { summary: 'signed in' });
      const link = page.controls.find((c) => c.role === 'link' && /^(sign in|log ?in)$/i.test(c.name));
      if (link && !st.opened) {
        st.opened = true;
        return call('click', { ref: link.ref });
      }
      return call('done', { summary: 'no login form and no sign-in link: already signed in' });
    }
    if (st.submitted) return call('give_up', { reason: 'the shop did not accept the test account' });
    const before = page.controls.filter((c) => c.role === 'textbox' && !/search|find/i.test(c.name) && page.controls.indexOf(c) < page.controls.indexOf(pw));
    const user = before[before.length - 1];
    if (user && !st.user) {
      st.user = true;
      return call('fill_credential', { ref: user.ref, field: 'username' });
    }
    if (!st.pw) {
      st.pw = true;
      return call('fill_credential', { ref: pw.ref, field: 'password' });
    }
    const button = page.controls.find((c) => c.role === 'button' && page.controls.indexOf(c) > page.controls.indexOf(pw));
    st.submitted = true;
    return button ? call('click', { ref: button.ref }) : call('give_up', { reason: 'no button to submit the login form' });
  }

  search(st, page, query) {
    const box = page.controls.find((c) => c.role === 'textbox' && /search|find/i.test(c.name)) || page.controls.find((c) => c.role === 'textbox');
    if (!box) return call('give_up', { reason: 'no search box on this page' });
    st.searched = true;
    return call('type', { ref: box.ref, text: query, submit: true });
  }

  /** Links on a results page that look like the product, when the page itself shows no prices. */
  candidates(st, page, want) {
    const wanted = new Set(norm(want).split(/[^a-z0-9]+/).filter((w) => w.length > 1));
    return page.controls.filter((c) => {
      if (c.role !== 'link' || NAV.test(c.name) || st.visited.has(c.name)) return false;
      return norm(c.name).split(/[^a-z0-9]+/).filter((w) => wanted.has(w)).length >= 2;
    });
  }

  /** The next listing on the page that fits the item and has not been reported yet. */
  record(st, page, item, found) {
    for (const l of found) {
      const key = norm(`${l.title}|${l.pack}|${l.priceText}|${l.inStock}`);
      if (st.recorded.has(key) || mismatch(item, l)) continue;
      st.recorded.add(key);
      return call('record_offer', {
        title: l.title,
        pack: l.pack,
        price_text: l.priceText,
        price_includes_vat: !/\bex\.? ?vat\b|exclud\w* vat/i.test(page.text),
        units_per_pack: unitsFromPack(l.pack, item.unit) ?? 1,
        in_stock: l.inStock,
      });
    }
    return null;
  }

  findOffers(st, page, item) {
    if (!st.searched) return this.search(st, page, (item.search || [item.want])[0]);
    const found = listings(page);
    const offer = this.record(st, page, item, found);
    if (offer) return offer;
    if (!found.length) {
      st.results ||= page.url;
      const link = this.candidates(st, page, item.want)[0];
      if (link) {
        st.visited.add(link.name);
        return call('click', { ref: link.ref });
      }
    } else if (st.results && page.url !== st.results && !st.returned?.has(page.url)) {
      // Back to the results to look at the remaining links.
      (st.returned ||= new Set()).add(page.url);
      return call('goto', { url: st.results });
    }
    const next = page.controls.find((c) => c.role === 'link' && /^next page$/i.test(c.name));
    if (next && !st.visited.has(page.url)) {
      st.visited.add(page.url);
      return call('click', { ref: next.ref });
    }
    return call('done', { summary: st.recorded.size ? `recorded ${st.recorded.size} listing(s)` : 'this shop does not list the item' });
  }

  addLine(st, page, line, lastReply) {
    if (/^DENIED/.test(lastReply)) return call('give_up', { reason: lastReply.slice(0, 200) });
    const want = String(line.packs);
    const sameProduct = (text) => norm(text).includes(norm(line.title)) && norm(text).includes(norm(line.pack));
    if (st.added) {
      // In the cart: make sure the quantity is right.
      const field = page.controls.find((c) => (c.role === 'number' || c.role === 'textbox') && c.value !== undefined && sameProduct(page.lines[c.line]) && !/search|find/i.test(c.name));
      if (st.needSave) {
        st.needSave = false;
        const save = page.controls.find((c) => c.role === 'button' && /save|update/i.test(c.name));
        if (save) return call('click', { ref: save.ref });
      }
      if (field && field.value !== want) {
        st.fixes = (st.fixes || 0) + 1;
        if (st.fixes > 2) return call('give_up', { reason: `the cart quantity stays at ${field.value}` });
        st.needSave = true;
        return call('type', { ref: field.ref, text: want });
      }
      return call('done', { summary: `cart holds ${want} × ${line.title} (${line.pack})` });
    }
    const found = listings(page);
    const sameOffer = (l) => norm(l.title) === norm(line.title) && l.priceText === line.price_text;
    const rec = found.find((l) => sameOffer(l) && norm(l.pack) === norm(line.pack)) ||
      found.find((l) => sameOffer(l) && norm(l.packText).includes(norm(line.pack)));
    if (!rec && line.url && page.url !== line.url && !st.visited.has(line.url)) {
      st.visited.add(line.url);
      return call('goto', { url: line.url });
    }
    if (!rec) {
      if (!st.searched) return this.search(st, page, line.query);
      const link = page.controls.find((c) => c.role === 'link' && norm(c.name) === norm(line.title) && !st.visited.has(c.name));
      if (link) {
        st.visited.add(link.name);
        return call('click', { ref: link.ref });
      }
      return call('give_up', { reason: 'the listing is no longer on the shop' });
    }
    let add = rec.controls.find((c) => c.role === 'button' && /\badd\b/i.test(c.name));
    // Some shops keep the add buttons below the table, named after the pack.
    add ||= rec.controls.length ? null : page.controls.find((c) => c.role === 'button' && /^add\b/i.test(c.name) && norm(c.name).includes(norm(line.pack)));
    if (!add) {
      const view = rec.controls.find((c) => c.role === 'link');
      if (view && !st.visited.has(view.name)) {
        st.visited.add(view.name);
        return call('click', { ref: view.ref });
      }
      return call('give_up', { reason: 'no way to add this listing to the cart' });
    }
    if (add.disabled) return call('give_up', { reason: 'the add button is disabled: the shop will not sell this now' });
    const qty = rec.controls.find((c) => c.role === 'number' || (c.role === 'textbox' && /quantity|qty/i.test(c.name)));
    if (qty && qty.value !== want) return call('type', { ref: qty.ref, text: want });
    st.added = true;
    return call('click', { ref: add.ref });
  }

  checkout(st, page, plan, lastReply) {
    if (/^Not accepted/.test(lastReply)) return call('give_up', { reason: lastReply.slice(0, 240) });
    if (/^DENIED/.test(lastReply)) return call('give_up', { reason: lastReply.slice(0, 200) });
    const place = page.controls.find((c) => c.role === 'button' && /place order|confirm order|pay now|buy now/i.test(c.name));
    if (!place) {
      const go = page.controls.find((c) => c.role === 'link' && /checkout/i.test(c.name));
      if (go && !st.wentCheckout) {
        st.wentCheckout = true;
        return call('click', { ref: go.ref });
      }
      const cart = page.controls.find((c) => c.role === 'link' && /^(cart|basket)/i.test(c.name));
      if (cart && !st.openedCart) {
        st.openedCart = true;
        return call('click', { ref: cart.ref });
      }
      return call('give_up', { reason: 'could not reach the checkout page' });
    }
    const lines = [];
    let below = -1; // the totals are read below the cart lines, not from anywhere else on the page
    for (const want of plan) {
      const i = page.lines.findIndex((l) => norm(l).includes(norm(want.title)) && norm(l).includes(norm(want.pack)));
      if (i < 0) continue;
      below = Math.max(below, i);
      let text = page.lines[i];
      if (amounts(text).length < 2) text += ` ${page.lines[i + 1] || ''}`;
      const a = amounts(text);
      if (a.length < 2) continue;
      const unit = a[0];
      const total = a[a.length - 1];
      lines.push({ title: want.title, pack: want.pack, quantity: Math.round(total / unit), unit_price: unit, line_total: total });
    }
    const after = (label) => {
      const i = page.lines.findIndex((l, n) => n > below && label.test(l));
      if (i < 0) return null;
      const rest = page.lines[i].slice(page.lines[i].search(label));
      const m = /£\d[\d,]*\.\d\d|\bfree\b/i.exec(rest) || /^£\d[\d,]*\.\d\d/.exec(page.lines[i + 1] || '');
      if (!m) return null;
      return /free/i.test(m[0]) ? 0 : Number(m[0].replace(/[£,]/g, ''));
    };
    const subtotal = after(/subtotal/i);
    const total = after(/^(order total|total to pay|total)\b/i);
    if (subtotal == null || total == null) return call('give_up', { reason: 'could not read the totals on the checkout page' });
    return call('report_cart', { lines, subtotal, delivery: after(/delivery/i) ?? 0, vat: after(/^vat at/i) ?? 0, total });
  }
}
