import { Order } from '../models/Order.js';
import { httpError } from '../utils/httpError.js';

/**
 * Same-day delivery windows for Obour. Guests can list them (checkout has no
 * token yet). Ids include the Cairo calendar day so they never collide with
 * an order id, and the route is registered before GET /api/orders/:id.
 *
 * When today's windows have all ended, tomorrow's windows are returned so
 * checkout is not hard-blocked overnight.
 */
const WINDOWS = [
  { suffix: '10-12', fromHour: 10, toHour: 12, label: '10:00 - 12:00' },
  { suffix: '12-14', fromHour: 12, toHour: 14, label: '12:00 - 14:00' },
  { suffix: '14-16', fromHour: 14, toHour: 16, label: '14:00 - 16:00' },
  { suffix: '16-18', fromHour: 16, toHour: 18, label: '16:00 - 18:00' },
  { suffix: '18-20', fromHour: 18, toHour: 20, label: '18:00 - 20:00' },
];

export function slotCapacity() {
  const n = Number(process.env.DELIVERY_SLOT_CAPACITY ?? 20);
  if (!Number.isInteger(n) || n < 1) return 20;
  return n;
}

export function cairoParts(now = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Africa/Cairo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  });
  const bag = { year: '', month: '', day: '', hour: '' };
  for (const part of fmt.formatToParts(now)) {
    if (Object.prototype.hasOwnProperty.call(bag, part.type)) {
      bag[part.type] = part.value;
    }
  }
  let hour = Number(bag.hour);
  if (!Number.isFinite(hour) || hour === 24) hour = 0;
  return {
    dayKey: `${bag.year}-${bag.month}-${bag.day}`,
    hour,
  };
}

export function shiftDayKey(dayKey, days) {
  const [year, month, day] = dayKey.split('-').map(Number);
  const utc = new Date(Date.UTC(year, month - 1, day + days));
  const y = utc.getUTCFullYear();
  const m = String(utc.getUTCMonth() + 1).padStart(2, '0');
  const d = String(utc.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

async function usageFor(ids) {
  if (!ids.length) return new Map();
  const rows = await Order.aggregate([
    {
      $match: {
        'deliverySlot.id': { $in: ids },
        status: { $ne: 'cancelled' },
      },
    },
    { $group: { _id: '$deliverySlot.id', used: { $sum: 1 } } },
  ]);
  return new Map(rows.map((row) => [row._id, row.used]));
}

function materialize(dayKey, { todayHour, counts, capacity }) {
  return WINDOWS.map((window) => {
    const id = `${dayKey}_${window.suffix}`;
    const used = counts.get(id) || 0;
    const isVisible = todayHour == null || window.toHour > todayHour;
    return {
      id,
      fromHour: window.fromHour,
      toHour: window.toHour,
      label: todayHour == null ? `${window.label} (${dayKey})` : window.label,
      capacity,
      used,
      isFull: used >= capacity,
      isVisible,
      dayKey,
    };
  }).filter((slot) => slot.isVisible);
}

export async function listDeliverySlots(now = new Date()) {
  const { dayKey, hour } = cairoParts(now);
  const capacity = slotCapacity();
  const todayIds = WINDOWS.map((window) => `${dayKey}_${window.suffix}`);
  const today = materialize(dayKey, {
    todayHour: hour,
    counts: await usageFor(todayIds),
    capacity,
  });
  if (today.length > 0) return today;

  const tomorrowKey = shiftDayKey(dayKey, 1);
  const tomorrowIds = WINDOWS.map((window) => `${tomorrowKey}_${window.suffix}`);
  return materialize(tomorrowKey, {
    todayHour: null,
    counts: await usageFor(tomorrowIds),
    capacity,
  });
}

export async function assertSlotAvailable(slotId) {
  const id = String(slotId ?? '').trim();
  if (!id) throw httpError(400, 'Delivery slot is required');
  const slots = await listDeliverySlots();
  const slot = slots.find((candidate) => candidate.id === id);
  if (!slot) throw httpError(400, 'Delivery slot is not available');
  if (slot.isFull) throw httpError(400, 'Delivery slot is full');
  return {
    id: slot.id,
    label: slot.label,
    fromHour: slot.fromHour,
    toHour: slot.toHour,
    dayKey: slot.dayKey,
  };
}
