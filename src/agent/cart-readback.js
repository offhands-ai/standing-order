import { isCommitControl } from '../guard/policy.js';
import { norm } from './compare.js';
import { displayedMoney } from '../merchant/money.js';

export function isCartPage(snap) {
  return /(?:^|\/)(?:[\w-]*[_-])?(?:cart|basket|bag)(?:\.\w+)?\/?$/i.test(new URL(snap.url).pathname)
    || snap.lines.some((line) => /^(?:#+\s*)?(?:(?:my|your|shopping) )?(?:cart|basket|bag)(?:\s*\(\d+\))?$/i.test(line));
}

// An editable cart may expose an order button directly on the shopping surface.
export function isCartSurface(snap) {
  const controls = Object.values(snap.elements);
  return isCartPage(snap) || snap.cartOverlays?.length > 0 || (controls.some(({ name }) => /^(?:continue shopping|close (?:cart|basket|bag|checkout))$/i.test(name))
    && controls.some(({ name }) => /^add to (?:cart|basket|bag)$/i.test(name))
    && controls.some(({ name }) => /^(?:remove|delete)(?:\s|$)/i.test(name)));
}

export function finalReviewControls(snap, supplier) {
  if (isCartSurface(snap)) return [];
  return Object.entries(snap.elements).filter(([, el]) => el.role === 'button' && isCommitControl(el, supplier));
}

export function readBrowserCart(snap, plan, currency = 'GBP') {
  const overlays = snap.cartOverlays || [];
  if (!overlays.length && !isCartPage(snap)) return;
  const words = (text) => norm(text).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const match = (values, want) => {
    const title = values.product.some((part) => norm(part) === norm(want.title));
    if (!title || (want.pack !== 'each' && !values.product.some((part) => words(part).includes(words(want.pack))))) return;
    const quantities = values.quantity.filter((part) => /^\d+$/.test(part));
    const unitPrices = values.price.filter((part) => /^[×x]\s+/u.test(part));
    const prices = [...new Set((unitPrices.length ? unitPrices : values.price)
      .map((part) => displayedMoney(part.replace(/^[×x]\s+|\s+each$/gu, ''), currency))
      .filter((price) => price > 0))];
    if (quantities.length !== 1 || prices.length !== 1) return;
    const quantity = Number(quantities[0]);
    const unit_price = prices[0];
    return { title: want.title, pack: want.pack, quantity, unit_price, line_total: quantity * unit_price };
  };
  const cardGroups = (cards) => cards.map((group) => group.map((parts) => ({ product: parts, price: parts, quantity: parts })));
  const groups = overlays.length ? (overlays.length === 1 ? cardGroups(overlays[0]) : [])
    : snap.cartTables.length === 1
    ? snap.cartTables[0].map((row) => [row])
    : snap.cartTables.length ? []
      : cardGroups(snap.cartCards);
  const lines = [];
  const remaining = [...plan];
  // A typed quantity that the page has not saved is not the cart.
  let verified = groups.length === plan.length && groups.length > 0 && !snap.unsavedQuantity;
  for (const group of groups) {
    const matches = remaining.flatMap((want) => {
      const line = group.map((parts) => match(parts, want)).find(Boolean);
      return line ? [{ want, line }] : [];
    });
    if (matches.length !== 1) {
      verified = false;
      continue;
    }
    const { want, line } = matches[0];
    remaining.splice(remaining.indexOf(want), 1);
    lines.push(line);
    if (line.quantity !== want.packs || line.unit_price !== want.price) verified = false;
  }
  return { currency, lines, verified, page_hash: snap.textHash, url: snap.url };
}
