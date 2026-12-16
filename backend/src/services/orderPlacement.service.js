import { Product } from '../models/Product.js';
import { Order } from '../models/Order.js';
import { OrderSequence } from '../models/OrderSequence.js';
import { FlashOffer } from '../models/FlashOffer.js';
import { User } from '../models/User.js';
import { resolveProductName } from '../utils/productLocale.js';
import { normalizePhone } from '../utils/phone.js';
import { httpError } from '../utils/httpError.js';
import {
  validateAndComputeDiscount,
  incrementPromoUsage,
} from './promotion.service.js';
import { sendPushToUser } from './notification.service.js';
import { money, resolvePaymentMethod, serverDeliveryFee, PAYMENT_METHOD_COD } from './orderMoney.js';
import { assertSlotAvailable } from './deliverySlots.js';
import {
  releaseFlashUsage,
  releasePromoUsage,
  restoreStockItems,
} from './orderLifecycle.js';
import { isTransactionNotSupported } from './withOptionalTransaction.js';

function sessionOptions(session) {
  return session ? { session } : {};
}

function formatOrderNumber(dayKey, seq) {
  return `${dayKey}${String(seq)}`;
}

function toDayKey(date) {
  const yy = String(date.getFullYear()).slice(-2);
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return `${yy}${mm}${dd}`;
}

async function nextOrderNumber(session) {
  const dayKey = toDayKey(new Date());
  const options = { new: true, upsert: true, ...sessionOptions(session) };
  const seqDoc = await OrderSequence.findOneAndUpdate(
    { dayKey },
    { $inc: { seq: 1 }, $setOnInsert: { dayKey } },
    options
  );
  return formatOrderNumber(dayKey, seqDoc.seq);
}

/**
 * Same product twice in one payload is one line. Stock and max-per-order
 * are checked against the merged quantity so a duplicate cannot oversell.
 */
export function mergeOrderItems(items) {
  if (!Array.isArray(items) || items.length === 0) {
    throw httpError(400, 'Order items are required');
  }
  const merged = new Map();
  for (const line of items) {
    const productId = String(line?.productId ?? '').trim();
    const quantity = Number(line?.quantity);
    if (!productId || !Number.isInteger(quantity) || quantity < 1) {
      throw httpError(400, 'Invalid order item');
    }
    merged.set(productId, (merged.get(productId) || 0) + quantity);
  }
  return [...merged.entries()].map(([productId, quantity]) => ({ productId, quantity }));
}

function offerIncludes(offer, productId) {
  return (offer.productIds || []).some((id) => String(id) === String(productId));
}

function remainingUnits(offer) {
  return Math.max(0, Number(offer.totalAvailable ?? 0) - Number(offer.totalUsed ?? 0));
}

async function loadLiveOffers(productIds) {
  const now = new Date();
  const offers = await FlashOffer.find({
    isEnabled: true,
    startsAt: { $lte: now },
    endsAt: { $gte: now },
    productIds: { $in: productIds },
  }).lean();
  return offers.filter((offer) => remainingUnits(offer) > 0);
}

/**
 * Prices every line from the catalog (sale price, else price). A live flash
 * offer replaces that unit price when the merged quantity still fits both
 * maxQtyPerOrder and the offer's remaining uses. Client money fields are
 * not read.
 */
export async function priceCart({ items, promoCode, locale = 'en' }) {
  const merged = mergeOrderItems(items);
  const productIds = merged.map((line) => line.productId);
  const products = await Product.find({ _id: { $in: productIds } });
  const byId = new Map(products.map((product) => [String(product._id), product]));
  const offers = await loadLiveOffers(productIds);

  const offerRemaining = new Map(offers.map((offer) => [String(offer._id), remainingUnits(offer)]));
  const offerUsedInOrder = new Map();
  const flashTotals = new Map();
  const lineItems = [];
  let subtotal = 0;

  for (const line of merged) {
    const product = byId.get(line.productId);
    if (!product || !product.isActive) {
      throw httpError(400, 'Invalid product in cart');
    }
    const displayName = resolveProductName(product, locale);
    const maxPer = product.maxOrderQty ?? 50;
    if (line.quantity > maxPer) {
      throw httpError(400, `Max ${maxPer} per order for ${displayName}`);
    }
    if (product.stock < line.quantity) {
      throw httpError(400, `Insufficient stock for ${displayName}`);
    }

    const catalogUnit =
      product.salePrice != null && !Number.isNaN(Number(product.salePrice))
        ? Number(product.salePrice)
        : Number(product.price);

    const candidates = offers
      .filter((offer) => {
        const id = String(offer._id);
        const already = offerUsedInOrder.get(id) || 0;
        return (
          offerIncludes(offer, line.productId) &&
          Number(offer.discountedPrice) <= catalogUnit &&
          line.quantity <= Number(offer.maxQtyPerOrder) &&
          already + line.quantity <= Number(offer.maxQtyPerOrder) &&
          (offerRemaining.get(id) || 0) >= line.quantity
        );
      })
      .sort((a, b) => Number(a.discountedPrice) - Number(b.discountedPrice));

    const chosen = candidates[0] || null;
    let unit = catalogUnit;
    let flashOfferId = null;
    if (chosen) {
      const id = String(chosen._id);
      unit = Number(chosen.discountedPrice);
      flashOfferId = chosen._id;
      offerRemaining.set(id, (offerRemaining.get(id) || 0) - line.quantity);
      offerUsedInOrder.set(id, (offerUsedInOrder.get(id) || 0) + line.quantity);
      flashTotals.set(id, (flashTotals.get(id) || 0) + line.quantity);
    }

    const lineTotal = money(unit * line.quantity);
    subtotal = money(subtotal + lineTotal);
    lineItems.push({
      productId: product._id,
      name: displayName,
      price: money(unit),
      listPrice: money(catalogUnit),
      flashOfferId,
      quantity: line.quantity,
      weightSnapshot: `${product.weightValue}${product.weightUnit}`,
      image: product.images?.[0] || '',
    });
  }

  let discountAmount = 0;
  let promotion = null;
  if (promoCode && String(promoCode).trim()) {
    const result = await validateAndComputeDiscount(promoCode, subtotal);
    discountAmount = result.discount;
    promotion = result.promotion;
  }

  const deliveryFee = serverDeliveryFee();
  const total = money(Math.max(0, subtotal - discountAmount + deliveryFee));
  const flashUsage = [...flashTotals.entries()].map(([offerId, quantity]) => ({
    offerId,
    quantity,
  }));

  return {
    lineItems,
    subtotal,
    discountAmount,
    deliveryFee,
    total,
    promoCode: promotion ? String(promoCode).trim().toUpperCase() : '',
    promotion,
    flashUsage,
  };
}

export function toQuoteResponse(priced) {
  return {
    items: priced.lineItems.map((item) => ({
      productId: item.productId,
      name: item.name,
      price: item.price,
      listPrice: item.listPrice,
      quantity: item.quantity,
      lineTotal: money(item.price * item.quantity),
      flashOfferId: item.flashOfferId || null,
    })),
    subtotal: priced.subtotal,
    discountAmount: priced.discountAmount,
    deliveryFee: priced.deliveryFee,
    total: priced.total,
    promoCode: priced.promoCode,
    paymentMethod: PAYMENT_METHOD_COD,
    paymentStatus: 'unpaid',
  };
}

export async function quoteOrder(input) {
  const priced = await priceCart(input);
  return toQuoteResponse(priced);
}

async function decrementStock(line, session) {
  const updated = await Product.findOneAndUpdate(
    {
      _id: line.productId,
      isActive: true,
      stock: { $gte: line.quantity },
    },
    { $inc: { stock: -line.quantity } },
    { new: true, ...sessionOptions(session) }
  );
  if (!updated) {
    throw httpError(400, `Insufficient stock for ${line.name}`);
  }
}

async function reserveFlashUsage(flashUsage, session) {
  const now = new Date();
  for (const entry of flashUsage) {
    const updated = await FlashOffer.findOneAndUpdate(
      {
        _id: entry.offerId,
        isEnabled: true,
        startsAt: { $lte: now },
        endsAt: { $gte: now },
        maxQtyPerOrder: { $gte: entry.quantity },
        $expr: {
          $lte: [{ $add: ['$totalUsed', entry.quantity] }, '$totalAvailable'],
        },
      },
      { $inc: { totalUsed: entry.quantity } },
      { new: true, ...sessionOptions(session) }
    );
    if (!updated) {
      throw httpError(409, 'Flash offer is no longer available');
    }
  }
}

async function compensate(taken) {
  await restoreStockItems(taken.stock);
  await releaseFlashUsage(taken.flash);
  await releasePromoUsage(taken.promotionId);
}

/**
 * Creates an order. Money, slot, and payment fields are computed here.
 * Pass `session` when the caller has a transaction; otherwise conditional
 * updates plus compensate() keep stock and flash usage consistent.
 */
export async function placeOrder({
  session = null,
  customerId = null,
  guestName = '',
  guestPhone = '',
  items,
  deliveryAddress,
  promoCode,
  notes = '',
  locale = 'en',
  deliverySlotId,
  paymentMethod,
}) {
  const method = resolvePaymentMethod(paymentMethod);
  if (!method) throw httpError(400, 'Payment method is not supported');

  const slot = await assertSlotAvailable(deliverySlotId);
  const priced = await priceCart({ items, promoCode, locale });

  const taken = { stock: [], flash: [], promotionId: null };
  try {
    for (const line of priced.lineItems) {
      await decrementStock(line, session);
      taken.stock.push({ productId: line.productId, quantity: line.quantity });
    }
    if (priced.flashUsage.length) {
      await reserveFlashUsage(priced.flashUsage, session);
      taken.flash = priced.flashUsage;
    }
    if (priced.promotion) {
      const reserved = await incrementPromoUsage(priced.promotion, session);
      if (!reserved) throw httpError(400, 'Promo code usage limit reached');
      taken.promotionId = priced.promotion._id;
    }

    const orderPayload = {
      customerId: customerId || null,
      guestName: customerId ? '' : String(guestName || '').trim(),
      guestPhone: customerId ? '' : normalizePhone(guestPhone),
      items: priced.lineItems,
      deliveryAddress,
      deliverySlot: slot,
      subtotal: priced.subtotal,
      deliveryFee: priced.deliveryFee,
      discountAmount: priced.discountAmount,
      total: priced.total,
      promoCode: priced.promoCode,
      promotionId: priced.promotion?._id || null,
      flashUsage: priced.flashUsage,
      notes: notes || '',
      status: 'pending',
      paymentMethod: method,
      paymentStatus: 'unpaid',
      stockRestored: false,
      orderNumber: await nextOrderNumber(session),
    };

    const [order] = await Order.create([orderPayload], sessionOptions(session));
    return order;
  } catch (error) {
    if (!session && !isTransactionNotSupported(error)) {
      await compensate(taken);
    }
    throw error;
  }
}

export async function notifyOrderPlaced(customerId, order) {
  if (!customerId || !order) return;
  try {
    const user = await User.findById(customerId);
    await sendPushToUser(
      user?.fcmTokens || [],
      'Order placed',
      `Your order ${order.orderNumber} is pending confirmation.`,
      { orderId: order._id.toString(), type: 'order_placed' }
    );
  } catch (error) {
    console.warn('Order push failed:', error?.message || error);
  }
}

export async function placeOrderInTransaction(opts) {
  return placeOrder(opts);
}
