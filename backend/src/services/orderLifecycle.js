import mongoose from 'mongoose';
import { Order } from '../models/Order.js';
import { Product } from '../models/Product.js';
import { FlashOffer } from '../models/FlashOffer.js';
import { Promotion } from '../models/Promotion.js';
import { httpError } from '../utils/httpError.js';
import { normalizePhone } from '../utils/phone.js';

export const ORDER_STATUSES = [
  'pending',
  'confirmed',
  'preparing',
  'on_the_way',
  'delivered',
  'cancelled',
];

/** Forward one step at a time. delivered and cancelled are terminal. */
export const STATUS_TRANSITIONS = {
  pending: new Set(['confirmed', 'cancelled']),
  confirmed: new Set(['preparing', 'cancelled']),
  preparing: new Set(['on_the_way', 'cancelled']),
  on_the_way: new Set(['delivered', 'cancelled']),
  delivered: new Set(),
  cancelled: new Set(),
};

const CUSTOMER_CANCELLABLE = new Set(['pending', 'confirmed']);

function sessionOptions(session) {
  return session ? { session } : {};
}

export async function restoreStockItems(items, session = null) {
  for (const item of items || []) {
    if (!item?.productId || !item.quantity) continue;
    await Product.updateOne(
      { _id: item.productId },
      { $inc: { stock: item.quantity } },
      sessionOptions(session)
    );
  }
}

export async function releaseFlashUsage(flashUsage, session = null) {
  for (const entry of flashUsage || []) {
    if (!entry?.offerId || !entry.quantity) continue;
    await FlashOffer.updateOne(
      { _id: entry.offerId, totalUsed: { $gte: entry.quantity } },
      { $inc: { totalUsed: -entry.quantity } },
      sessionOptions(session)
    );
  }
}

export async function releasePromoUsage(promotionId, session = null) {
  if (!promotionId) return;
  await Promotion.updateOne(
    { _id: promotionId, usageCount: { $gte: 1 } },
    { $inc: { usageCount: -1 } },
    sessionOptions(session)
  );
}

async function finishRestore(order) {
  const claimed = await Order.findOneAndUpdate(
    { _id: order._id, status: 'cancelled', stockRestored: { $ne: true } },
    { $set: { stockRestored: true } },
    { new: false }
  );
  if (!claimed) return Order.findById(order._id);
  try {
    await restoreStockItems(claimed.items);
    await releaseFlashUsage(claimed.flashUsage);
    await releasePromoUsage(claimed.promotionId);
  } catch (error) {
    await Order.updateOne({ _id: order._id }, { $set: { stockRestored: false } });
    throw error;
  }
  return Order.findById(order._id);
}

function ownsOrder(order, actor) {
  if (actor.type === 'admin') return true;
  if (actor.type === 'customer') {
    return Boolean(order.customerId) && String(order.customerId) === String(actor.id);
  }
  if (actor.type === 'guest') {
    if (order.customerId) return false;
    const phone = normalizePhone(actor.phone);
    if (!phone) return false;
    return normalizePhone(order.guestPhone) === phone;
  }
  return false;
}

/**
 * Cancel an order and put stock (and flash/promo usage) back exactly once.
 * A second cancel finds stockRestored already set and does not increment again.
 */
export async function cancelOwnedOrder({ orderId, actor, reason }) {
  const reasonText = String(reason ?? '').trim();
  if (reasonText.length === 0) {
    throw httpError(400, 'Cancellation reason is required');
  }
  if (!mongoose.Types.ObjectId.isValid(orderId)) {
    throw httpError(404, 'Order not found');
  }

  const existing = await Order.findById(orderId);
  if (!existing || !ownsOrder(existing, actor)) {
    throw httpError(404, 'Order not found');
  }

  if (existing.status === 'cancelled') {
    if (existing.stockRestored) return existing;
    return finishRestore(existing);
  }

  const allowed =
    actor.type === 'admin'
      ? ['pending', 'confirmed', 'preparing', 'on_the_way']
      : [...CUSTOMER_CANCELLABLE];
  if (!allowed.includes(existing.status)) {
    throw httpError(409, `Cannot change order from ${existing.status} to cancelled`);
  }

  const previous = await Order.findOneAndUpdate(
    {
      _id: existing._id,
      status: existing.status,
      stockRestored: { $ne: true },
    },
    {
      $set: {
        status: 'cancelled',
        cancellationReason: reasonText,
        stockRestored: true,
      },
    },
    { new: false }
  );

  if (!previous) {
    const again = await Order.findById(orderId);
    if (again?.status === 'cancelled') {
      if (again.stockRestored) return again;
      return finishRestore(again);
    }
    throw httpError(409, `Cannot change order from ${existing.status} to cancelled`);
  }

  try {
    await restoreStockItems(previous.items);
    await releaseFlashUsage(previous.flashUsage);
    await releasePromoUsage(previous.promotionId);
  } catch (error) {
    await Order.updateOne({ _id: previous._id }, { $set: { stockRestored: false } });
    throw error;
  }

  return Order.findById(orderId);
}

export async function transitionOrderStatus({ orderId, nextStatus, cancellationReason }) {
  if (!ORDER_STATUSES.includes(nextStatus)) {
    throw httpError(400, 'Invalid status');
  }
  if (nextStatus === 'cancelled') {
    return cancelOwnedOrder({
      orderId,
      actor: { type: 'admin' },
      reason: cancellationReason,
    });
  }
  if (!mongoose.Types.ObjectId.isValid(orderId)) {
    throw httpError(404, 'Not found');
  }

  const fromStatuses = Object.entries(STATUS_TRANSITIONS)
    .filter(([, destinations]) => destinations.has(nextStatus))
    .map(([from]) => from);

  const updated = await Order.findOneAndUpdate(
    { _id: orderId, status: { $in: fromStatuses } },
    { $set: { status: nextStatus } },
    { new: true }
  );
  if (updated) return updated;

  const existing = await Order.findById(orderId);
  if (!existing) throw httpError(404, 'Not found');
  throw httpError(409, `Cannot change order from ${existing.status} to ${nextStatus}`);
}
