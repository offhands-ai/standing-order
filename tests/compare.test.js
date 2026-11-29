import test from 'node:test';
import assert from 'node:assert/strict';
import { toPence, unitsFromPack, mismatch, compare } from '../src/agent/compare.js';

test('prices are read to the penny', () => {
  assert.equal(toPence('£18.40'), 1840);
  assert.equal(toPence('£1,204.05 inc VAT'), 120405);
  assert.equal(toPence('free'), null);
});

test('pack sizes become units of what the job asks for', () => {
  assert.equal(unitsFromPack('Box of 5 reams (2,500 sheets)', 'ream'), 5);
  assert.equal(unitsFromPack('Single ream (500 sheets)', 'ream'), 1);
  assert.equal(unitsFromPack('Box of 200', 'glove'), 200);
  assert.equal(unitsFromPack('500g bag', 'kg'), 0.5);
  assert.equal(unitsFromPack('1kg', 'kg'), 1);
  assert.equal(unitsFromPack('Each', 'cartridge'), 1);
});

test('a listing that breaks the must or must-not words is not a match', () => {
  const item = { want: 'Corvid C26 black toner', must: ['C26', 'black'], must_not: ['C26X', 'cyan'] };
  assert.equal(mismatch(item, { title: 'Corvid C26 Black Toner Cartridge', pack: 'Each' }), null);
  assert.ok(mismatch(item, { title: 'Corvid C26X High Yield Black Toner Cartridge', pack: 'Each' }));
  assert.ok(mismatch(item, { title: 'Corvid C26 Toner, Cyan', pack: 'Single cartridge' }));
});

const job = {
  budget: 100,
  vat_rate: 0.2,
  suppliers: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }, { id: 'c', name: 'C' }],
  items: [
    { id: 'paper', want: 'A4 paper', unit: 'ream', quantity: 20, must: ['A4'] },
    { id: 'coffee', want: 'coffee beans', unit: 'kg', quantity: 2, must: ['coffee'] },
  ],
};
const offer = (supplier, item, title, pack, pence, units, extra = {}) => ({ supplier, item, title, pack, price: pence, price_text: `£${(pence / 100).toFixed(2)}`, includes_vat: true, units_per_pack: units, in_stock: true, ...extra });

test('the comparison is on the whole list, VAT included, and explains exclusions', () => {
  const offers = [
    offer('a', 'paper', 'A4 paper', 'Box of 5 reams', 1840, 5),
    offer('a', 'paper', 'A4 paper', 'Single ream', 410, 1),
    offer('a', 'coffee', 'Coffee beans', '1kg bag', 1350, 1),
    // B looks cheaper until VAT is added: 1500 * 4 * 1.2 = 7200 against A's 7360.
    offer('b', 'paper', 'A4 paper', 'Box of 5 reams', 1500, 5, { includes_vat: false }),
    offer('b', 'coffee', 'Coffee beans', '500g bag', 600, 0.5, { includes_vat: false }),
    offer('c', 'paper', 'A4 paper', 'Box of 5 reams', 1000, 5),
    offer('c', 'coffee', 'Coffee beans', '1kg bag', 900, 1, { in_stock: false }),
  ];
  const out = compare(job, offers);
  const by = Object.fromEntries(out.suppliers.map((s) => [s.supplier, s]));
  assert.equal(by.a.estimate, 4 * 1840 + 2 * 1350);
  assert.equal(by.a.lines.find((l) => l.item === 'paper').packs, 4, 'the box of five is cheaper per ream than single reams');
  assert.equal(by.b.estimate, Math.round((4 * 1500 + 4 * 600) * 1.2));
  assert.equal(by.b.lines.find((l) => l.item === 'coffee').packs, 4, 'four 500g bags make 2kg');
  assert.equal(by.c.eligible, false);
  assert.match(by.c.reasons.join(' '), /coffee/);
  assert.equal(out.best.supplier, 'a');
});

test('a supplier whose survey failed is excluded with the reason', () => {
  const out = compare(job, [], { a: 'sign-in failed' });
  assert.equal(out.best, null);
  assert.match(out.suppliers.find((s) => s.supplier === 'a').reasons.join(' '), /sign-in failed/);
});
