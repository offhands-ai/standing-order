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

export function formatMoney(minor, currency = 'GBP') {
  const digits = currencyDigits(currency);
  return new Intl.NumberFormat('en-GB', { style: 'currency', currency, useGrouping: false })
    .format(minor / 10 ** digits);
}

export function displayedMoney(text, currency) {
  const digits = currencyDigits(currency);
  if (digits === undefined) return null;
  const symbol = (display) => new Intl.NumberFormat('en-GB', { style: 'currency', currency, currencyDisplay: display })
    .formatToParts(0).find((part) => part.type === 'currency')?.value;
  const marks = [currency, symbol('symbol'), symbol('narrowSymbol'), ...(currency === 'INR' ? ['Rs.', 'Rs'] : [])];
  const value = text.trim().replace(/\s+(?:ex|exc|excl|inc|incl)\.?\s+VAT$/i, '');
  const mark = marks.find((prefix) => prefix && value.toUpperCase().startsWith(prefix.toUpperCase()));
  if (!mark) return null;
  const amount = value.slice(mark.length).trim();
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})+,\d{3})(?:\.\d+)?$/.test(amount)) return null;
  if ((amount.split('.')[1]?.length || 0) > digits) return null;
  const major = Number(amount.replaceAll(',', ''));
  return major === 0 ? 0 : toMinorUnits(major, digits) ?? null;
}

export function observedAmounts(text, currency) {
  const tokens = text.match(/(?<![\p{L}\p{Sc}])(?:[A-Z]{3}|Rs\.?|[A-Z]{0,3}\p{Sc})\s*\d+(?:[,.]\d+)*/giu) || [];
  return new Set(tokens.map((token) => displayedMoney(token, currency)).filter((amount) => amount !== null));
}
