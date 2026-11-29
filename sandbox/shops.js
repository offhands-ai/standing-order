// Catalogue and pricing rules for the three fictional supplier shops.
// Every company, product and address here is made up. Prices are in pence.

export const TEST_ACCOUNT = {
  email: 'buyer@standing-order.test',
  // A throwaway password for a shop that only exists on localhost.
  password: process.env.SANDBOX_PASSWORD || 'sandbox-only-password',
};

export const CONTROL_PORT = Number(process.env.SANDBOX_CONTROL_PORT || 4100);

export const SHOPS = {
  northgate: {
    port: Number(process.env.NORTHGATE_PORT || 4101),
    name: 'Northgate Office Supply',
    vat: 'included',
    delivery: { fee: 495, freeOver: 5000 },
    products: [
      { sku: 'NG-1001', title: 'A4 Copier Paper 80gsm White', pack: 'Box of 5 reams (2,500 sheets)', price: 1840, stock: true },
      { sku: 'NG-1002', title: 'A4 Copier Paper 80gsm White', pack: 'Single ream (500 sheets)', price: 410, stock: true },
      { sku: 'NG-1003', title: 'A4 Premium Paper 100gsm White', pack: 'Box of 5 reams (2,500 sheets)', price: 2750, stock: true },
      { sku: 'NG-2001', title: 'Corvid C26 Black Toner Cartridge', pack: 'Each', price: 4100, stock: true },
      { sku: 'NG-2002', title: 'Corvid C26X High Yield Black Toner Cartridge', pack: 'Each', price: 6300, stock: true },
      { sku: 'NG-3001', title: 'Nitrile Gloves Powder-Free Blue, Medium', pack: 'Box of 100', price: 620, stock: true },
      { sku: 'NG-3002', title: 'Nitrile Gloves Powder-Free Blue, Large', pack: 'Box of 100', price: 620, stock: true },
      { sku: 'NG-4001', title: 'House Blend Coffee Beans', pack: '1kg bag', price: 1350, stock: true },
      { sku: 'NG-4002', title: 'House Blend Ground Coffee', pack: '1kg bag', price: 1290, stock: true },
      { sku: 'NG-5001', title: 'Heavy Duty Bin Liners 90L', pack: 'Roll of 50', price: 780, stock: true },
    ],
  },
  larkfield: {
    port: Number(process.env.LARKFIELD_PORT || 4102),
    name: 'Larkfield Office Direct',
    vat: 'added',
    vatRate: 0.2,
    delivery: { fee: 350, freeOver: 10000 },
    products: [
      { sku: 'LK-A4-80-5', title: 'Larkfield A4 Paper 80gsm', pack: 'Box of 5 reams', price: 1496, stock: true },
      { sku: 'LK-A4-80-1', title: 'Larkfield A4 Paper 80gsm', pack: '1 ream', price: 340, stock: true },
      { sku: 'LK-TN-C26', title: 'Corvid C26 Toner, Black', pack: 'Single cartridge', price: 3325, stock: true },
      { sku: 'LK-TN-C26C', title: 'Corvid C26 Toner, Cyan', pack: 'Single cartridge', price: 3500, stock: false },
      { sku: 'LK-GL-M-200', title: 'Nitrile Gloves, Medium', pack: 'Box of 200', price: 950, stock: true },
      { sku: 'LK-GL-S-200', title: 'Nitrile Gloves, Small', pack: 'Box of 200', price: 950, stock: true },
      { sku: 'LK-CF-1', title: 'Coffee Beans, House Blend', pack: '1kg', price: 1080, stock: true },
      { sku: 'LK-ST-12', title: 'Sticky Notes 76x76mm Yellow', pack: 'Pack of 12', price: 415, stock: true },
    ],
  },
  tessellate: {
    port: Number(process.env.TESSELLATE_PORT || 4103),
    name: 'Tessellate Supply Co',
    vat: 'included',
    delivery: { fee: 995, freeOver: 7500 },
    products: [
      { sku: 'TS-PAP-5', title: 'A4 printer paper, 80gsm', pack: 'Box of 5 reams', price: 1840, stock: true },
      { sku: 'TS-PAP-10', title: 'A4 printer paper, 80gsm', pack: 'Box of 10 reams', price: 3390, stock: true },
      { sku: 'TS-TON-26', title: 'Corvid C26 black toner cartridge', pack: 'Each', price: 3850, stock: false },
      { sku: 'TS-GLV-M', title: 'Nitrile gloves, medium', pack: 'Box of 100', price: 590, stock: true },
      { sku: 'TS-COF-500', title: 'Coffee beans, house blend', pack: '500g bag', price: 740, stock: true },
      { sku: 'TS-BAT-40', title: 'AA alkaline batteries', pack: 'Pack of 40', price: 1125, stock: true },
    ],
  },
};

export const money = (pence) => `£${(pence / 100).toFixed(2)}`;

/** Totals for a cart: [{sku, qty}] against a shop definition and its live overrides. */
export function cartTotals(shop, lines, overrides = {}) {
  const priced = lines.map((l) => {
    const p = shop.products.find((x) => x.sku === l.sku);
    const price = overrides.price?.[l.sku] ?? p.price;
    return { ...l, title: p.title, pack: p.pack, price, lineTotal: price * l.qty };
  });
  const subtotal = priced.reduce((s, l) => s + l.lineTotal, 0);
  const delivery = subtotal === 0 || subtotal >= shop.delivery.freeOver ? 0 : shop.delivery.fee;
  const vat = shop.vat === 'added' ? Math.round((subtotal + delivery) * shop.vatRate) : 0;
  return { lines: priced, subtotal, delivery, vat, total: subtotal + delivery + vat };
}
