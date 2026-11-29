const currencies = new Set(Intl.supportedValuesOf('currency'));

export function currencyDigits(currency) {
  if (!currencies.has(currency)) return undefined;
  return new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits;
}

export function toMinorUnits(value, digits) {
  if (!Number.isFinite(value) || digits === undefined || value <= 0) return undefined;
  const fixed = value.toFixed(digits);
  if (Number(fixed) !== value) return undefined;
  const amount = Number(fixed.replace('.', ''));
  return Number.isSafeInteger(amount) && amount > 0 ? amount : undefined;
}
