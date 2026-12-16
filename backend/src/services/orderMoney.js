/** Round to piasters (2 decimal places). */
export function money(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
}

/**
 * Delivery fee is server-owned. Client payloads are ignored.
 * DELIVERY_FEE is optional; the historical checkout fee (30) is the default.
 */
export function serverDeliveryFee() {
  const raw = process.env.DELIVERY_FEE;
  if (raw == null || String(raw).trim() === '') return 30;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return 30;
  return money(n);
}

export const PAYMENT_METHOD_COD = 'cash_on_delivery';

export function resolvePaymentMethod(input) {
  if (input == null || input === '') return PAYMENT_METHOD_COD;
  if (input === PAYMENT_METHOD_COD) return PAYMENT_METHOD_COD;
  return null;
}

const WEAK_SEED_PASSWORDS = new Set(['123456', '0000', 'ChangeMe123!']);

export function isBlockedSeedPassword(password) {
  return WEAK_SEED_PASSWORDS.has(String(password ?? ''));
}
