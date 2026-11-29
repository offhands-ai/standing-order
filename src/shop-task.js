import fs from 'node:fs';
import path from 'node:path';
import { validateJob } from './job.js';
import { readLog, verifyChain } from './audit/log.js';
import { SHOPS } from '../sandbox/shops.js';

const sandboxShop = (origin) => Object.entries(SHOPS).find(([, shop]) => origin === `http://127.0.0.1:${shop.port}`);

export function shopTask(flags) {
  const job = { id: 'ad-hoc-shop', title: 'Shopping task', currency: 'GBP', stop_only: true, suppliers: [], items: [] };
  const testAccounts = new Map();
  let item;
  let supplier;
  for (const token of flags) {
    const { name, value } = token;
    if (!value.trim()) throw new Error(`--${name} requires a value`);
    switch (name) {
      case 'site': {
        const url = new URL(value);
        if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
          throw new Error('--site needs an HTTP(S) URL without credentials');
        }
        const local = sandboxShop(url.origin);
        supplier = {
          id: local?.[0] || `site-${job.suppliers.length + 1}`,
          name: local?.[1].name || url.host,
          origin: url.origin,
          start_url: url.href,
          commit: local ? ['POST /checkout/place'] : [],
          ...(local ? { account: {} } : { read_only: true }),
        };
        if (job.suppliers.some((s) => s.origin === supplier.origin)) throw new Error('List each site origin once');
        job.suppliers.push(supplier);
        break;
      }
      case 'item':
        item = { id: `item-${job.items.length + 1}`, want: value, unit: 'each', quantity: 1 };
        job.items.push(item);
        break;
      case 'qty':
      case 'unit':
      case 'max-price':
        if (!item) throw new Error(`--${name} must follow --item`);
        if (name === 'qty') {
          item.quantity = Number(value);
          if (!Number.isSafeInteger(item.quantity) || item.quantity <= 0) throw new Error('--qty must be a positive integer');
        }
        if (name === 'unit') item.unit = value;
        if (name === 'max-price') item.max_unit_price = Number(value);
        break;
      case 'test-user':
      case 'test-password': {
        if (!supplier) throw new Error(`--${name} must follow --site`);
        const account = testAccounts.get(supplier.id) || {};
        account[name === 'test-user' ? 'username' : 'password'] = value;
        testAccounts.set(supplier.id, account);
        supplier.account = {};
        break;
      }
      case 'budget':
        job.budget = Number(value);
        break;
      case 'currency':
        job.currency = value.toUpperCase();
        break;
      default:
        throw new Error(`Unexpected shopping option --${name}`);
    }
  }
  for (const { username, password } of testAccounts.values()) {
    if (!(username && password)) {
      throw new Error('A published test account needs both --test-user and --test-password');
    }
  }
  return validateJob(job, { testAccounts });
}

/**
 * A read-only look at the listing an earlier run selected through a shop's agent
 * interface. The selection comes from that run's verified log; the page address is
 * given by the person, and must be on the selected shop.
 */
export function reviewTask(runDir, page) {
  const file = path.join(runDir, 'audit.jsonl');
  const chain = verifyChain(file);
  if (!chain.ok) throw new Error(`the run log does not verify: ${chain.error}`);
  const compared = readLog(file).findLast((entry) => entry.type === 'merchant.compare')?.data;
  const quote = compared?.quotes.find((q) => q.supplier === compared.best);
  if (!quote?.unit_price) throw new Error('that run holds no selection made across shops');
  const recorded = JSON.parse(fs.readFileSync(path.join(runDir, 'job.json'), 'utf8'));
  const shop = recorded.suppliers.find((s) => s.id === quote.supplier);
  let url;
  try {
    url = new URL(page);
  } catch {
    throw new Error('--page needs the address of the selected listing');
  }
  if (url.origin !== new URL(shop.origin).origin || url.username || url.password) throw new Error(`--page must be a page on ${shop.origin}`);
  const { id, want, unit, quantity, must, must_not } = recorded.items[0];
  return validateJob({
    id: `review-${path.basename(runDir)}`,
    title: `Selected listing at ${shop.name}`,
    currency: recorded.currency,
    budget: recorded.budget,
    stop_only: true,
    review: { run: path.basename(runDir), supplier: quote.supplier, title: quote.title, variant_id: quote.variant_id, unit_price: quote.unit_price, quantity: compared.quantity },
    suppliers: [{ id: shop.id, name: shop.name, origin: shop.origin, start_url: url.href, commit: [], read_only: true }],
    items: [{ id, want, unit, quantity, must, must_not }],
  });
}
