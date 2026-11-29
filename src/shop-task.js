import { validateJob } from './job.js';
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
