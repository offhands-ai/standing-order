// Choosing the supplier is arithmetic, so it is done in code and not by the model.

import { currencyDigits, formatMoney, toMinorUnits } from '../merchant/money.js';

export const toPence = (text) => {
  const m = /(-?\d[\d,]*)(?:\.(\d{1,2}))?/.exec(String(text).replace(/\s/g, ''));
  if (!m) return null;
  return Number(m[1].replace(/,/g, '')) * 100 + Number((m[2] || '0').padEnd(2, '0'));
};
export const gbp = (pence) => `£${(pence / 100).toFixed(2)}`;
export const norm = (s) => String(s).toLowerCase().replace(/\s+/g, ' ').trim();

/** How many of the wanted unit one pack holds, when the pack text says so plainly. */
export function unitsFromPack(pack, unit) {
  const s = norm(pack).replace(/(\d),(\d)/g, '$1$2');
  const u = unit.toLowerCase();
  if (u === 'kg') {
    let m = /(\d+(?:\.\d+)?)\s*kg\b/.exec(s);
    if (m) return Number(m[1]);
    m = /(\d+)\s*g\b/.exec(s);
    return m ? Number(m[1]) / 1000 : null;
  }
  const literalUnit = u.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let m = new RegExp(`(\\d+)\\s*(?:x\\s*)?${literalUnit}s?\\b`).exec(s);
  if (m) return Number(m[1]);
  if (new RegExp(`\\b(single|one)\\s+${literalUnit}\\b`).test(s)) return 1;
  m = /\b(?:box|pack|case|bag|roll|carton) of (\d+)\b/.exec(s);
  if (m) return Number(m[1]);
  if (/^(each|single)$/.test(s)) return 1;
  return null;
}

/** Why an offer does not meet the item's requirements, or null if it does. */
export function mismatch(item, offer) {
  const text = norm(`${offer.title} ${offer.pack}`);
  for (const w of item.must || []) if (!text.includes(norm(w))) return `"${w}" is not in the listing`;
  for (const w of item.must_not || []) if (new RegExp(`(^|[^a-z0-9])${norm(w).replace(/[^a-z0-9 ]/g, '\\$&')}([^a-z0-9]|$)`).test(text)) return `the listing says "${w}"`;
  return null;
}

/**
 * @param {object} job
 * @param {object[]} offers  [{ supplier, item, title, pack, price, includes_vat, units_per_pack, in_stock }]
 * @param {object} failed    supplier id -> reason or { status, reason }, for suppliers left out of comparison
 */
export function compare(job, offers, failed = {}) {
  const currency = job.currency || 'GBP';
  const digits = currencyDigits(currency);
  const rate = job.vat_rate ?? 0.2;
  const suppliers = job.suppliers.map((s) => {
    const failure = failed[s.id];
    if (failure) {
      const { status, reason } = typeof failure === 'string' ? { reason: failure } : failure;
      return { supplier: s.id, name: s.name, eligible: false, status, reasons: [reason], lines: [] };
    }
    const lines = [];
    const reasons = [];
    for (const item of job.items) {
      const mine = offers.filter((o) => o.supplier === s.id && o.item === item.id);
      const priced = mine
        .filter((o) => o.in_stock)
        .map((o) => {
          const packs = Math.ceil(item.quantity / o.units_per_pack - 1e-9);
          const net = packs * o.price;
          const gross = o.includes_vat ? net : Math.round(net * (1 + rate));
          return { ...o, packs, gross, unit_gross: gross / (packs * o.units_per_pack) };
        })
        .filter((o) => item.max_unit_price == null || o.unit_gross <= toMinorUnits(item.max_unit_price, digits) + 1e-6)
        .sort((a, b) => a.gross - b.gross || a.packs - b.packs);
      if (priced.length) lines.push(priced[0]);
      else if (!mine.length) reasons.push(`${item.id}: not found`);
      else if (!mine.some((o) => o.in_stock)) reasons.push(`${item.id}: out of stock`);
      else reasons.push(`${item.id}: over the price limit of ${formatMoney(toMinorUnits(item.max_unit_price, digits), currency)} per ${item.unit}`);
    }
    return { supplier: s.id, name: s.name, eligible: reasons.length === 0, reasons, lines, estimate: lines.reduce((t, l) => t + l.gross, 0) };
  });
  const ranked = suppliers.filter((s) => s.eligible).sort((a, b) => a.estimate - b.estimate);
  return { suppliers, ranked: ranked.map((s) => s.supplier), best: ranked[0] || null };
}
