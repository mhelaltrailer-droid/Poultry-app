import { Promotion } from '../models/Promotion.js';

export async function validateAndComputeDiscount(code, subtotal) {
  if (!code?.trim()) return { discount: 0, promotion: null };
  const promo = await Promotion.findOne({
    code: code.trim().toUpperCase(),
    isActive: true,
  });
  if (!promo) throw Object.assign(new Error('Invalid promo code'), { status: 400 });
  if (promo.expiresAt && promo.expiresAt < new Date()) {
    throw Object.assign(new Error('Promo code expired'), { status: 400 });
  }
  if (promo.usageLimit != null && promo.usageCount >= promo.usageLimit) {
    throw Object.assign(new Error('Promo code usage limit reached'), { status: 400 });
  }
  if (subtotal < promo.minOrderAmount) {
    throw Object.assign(
      new Error(`Minimum order amount is ${promo.minOrderAmount}`),
      { status: 400 }
    );
  }
  let discount =
    promo.discountType === 'percent'
      ? (subtotal * promo.discountValue) / 100
      : promo.discountValue;
  if (promo.maxDiscount != null && discount > promo.maxDiscount) {
    discount = promo.maxDiscount;
  }
  discount = Math.min(discount, subtotal);
  return { discount: Math.round(discount * 100) / 100, promotion: promo };
}

/**
 * Increments usage only while the promo is still under its limit.
 * Returns false when a concurrent order already consumed the last use.
 */
export async function incrementPromoUsage(promotion, session = null) {
  if (!promotion?._id) return false;
  const filter = { _id: promotion._id, isActive: true };
  if (promotion.usageLimit != null) {
    filter.usageCount = { $lt: promotion.usageLimit };
  }
  const updated = await Promotion.findOneAndUpdate(
    filter,
    { $inc: { usageCount: 1 } },
    { new: true, ...(session ? { session } : {}) }
  );
  return Boolean(updated);
}
