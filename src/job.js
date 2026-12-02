// Loading and checking the job file: what to buy, where, and within what limits.

import fs from 'node:fs';
import path from 'node:path';
import { currencyDigits, toMinorUnits } from './merchant/money.js';
import { TEST_ACCOUNT } from '../sandbox/shops.js';

const isLoopback = (origin) => /^(127\.0\.0\.1|localhost|\[::1\])$/.test(new URL(origin).hostname);

export function loadJob(file, env = process.env) {
  const job = JSON.parse(fs.readFileSync(file, 'utf8'));
  return validateJob(job, { source: file, env });
}

export function validateJob(job, { source = 'Shopping task', env = process.env, testAccounts = new Map() } = {}) {
  const problems = [];
  if (!job.id) problems.push('id is missing');
  if (!(job.budget > 0)) problems.push('budget must be a positive number');
  if (!Array.isArray(job.suppliers) || !job.suppliers.length) problems.push('at least one supplier is needed');
  if (!Array.isArray(job.items) || !job.items.length) problems.push('at least one item is needed');
  for (const s of job.suppliers || []) {
    try {
      s.origin = new URL(s.origin).origin;
    } catch {
      problems.push(`supplier ${s.id}: origin is not a URL`);
      continue;
    }
    if (s.merchant_protocol) {
      const config = s.merchant_protocol;
      const item = job.items?.[0];
      const digits = currencyDigits(job.currency);
      const clientPath = env.STANDING_ORDER_SHOP_CLIENT;
      if (!job.suppliers.every((other) => other.merchant_protocol) || job.items?.length !== 1 || config.transport !== 'shop_cli' ||
          !/^[A-Z]{2}$/.test(config.country) || !Number.isSafeInteger(item?.quantity) ||
          (Object.hasOwn(config, 'title') && (typeof config.title !== 'string' || !config.title.trim()))) {
        problems.push('Shop guest jobs require Shop suppliers only, one item, a country and an integer quantity');
      }
      if (Object.hasOwn(config, 'client_path')) problems.push('client_path is not accepted in Shop job data');
      if (typeof clientPath !== 'string' || !path.isAbsolute(clientPath)) {
        problems.push('set STANDING_ORDER_SHOP_CLIENT to the official Shop CLI entry point in the worker environment');
      }
      if (!toMinorUnits(job.budget, digits) || !toMinorUnits(item?.max_unit_price, digits)) {
        problems.push('Shop guest jobs require a supported currency and positive amounts at its minor-unit precision');
      }
      Object.defineProperty(s, 'shopClientPath', { value: clientPath, enumerable: false, writable: false, configurable: false });
      Object.defineProperty(s, 'credentials', { value: { username: '', password: '' }, enumerable: false });
      continue;
    }
    const digits = currencyDigits(job.currency ?? 'GBP');
    if (!toMinorUnits(job.budget, digits) || job.items?.some((item) => item.max_unit_price != null && !toMinorUnits(item.max_unit_price, digits))) {
      problems.push('browser jobs require a supported currency and positive amounts at its minor-unit precision');
    }
    if (!job.stop_only && (!Array.isArray(s.commit) || !s.commit.length)) problems.push(`supplier ${s.id}: list the request(s) that place an order under "commit"`);
    const testAccount = testAccounts.get(s.id);
    const useSandboxAccount = s.account && !s.read_only && isLoopback(s.origin);
    const username = testAccount?.username || env[s.account?.username_env] || (useSandboxAccount ? TEST_ACCOUNT.email : '');
    const password = testAccount?.password || env[s.account?.password_env] || (useSandboxAccount ? TEST_ACCOUNT.password : '');
    // Kept off the supplier object so it cannot end up in a log or a prompt by accident.
    Object.defineProperty(s, 'credentials', { value: { username, password }, enumerable: false });
  }
  for (const item of job.items || []) {
    if (!item.id || !item.want || !item.unit || !(item.quantity > 0)) problems.push(`item ${item.id || '?'}: id, want, unit and quantity are required`);
  }
  if (problems.length) throw new Error(`${source} is not a usable job:\n- ${problems.join('\n- ')}`);
  return job;
}

/** The supplier as it may appear in logs and prompts. */
export const publicSupplier = (s) => ({ id: s.id, name: s.name, origin: s.origin, commit: s.commit, orders_path: s.orders_path, read_only: s.read_only });
