import { Router } from 'express';
import { body, validationResult } from 'express-validator';
import mongoose from 'mongoose';
import { Order } from '../models/Order.js';
import { authenticate, requireCustomer } from '../middleware/auth.js';
import { normalizePhone } from '../utils/phone.js';
import { listDeliverySlots } from '../services/deliverySlots.js';
import { quoteOrder, placeOrder, notifyOrderPlaced } from '../services/orderPlacement.service.js';
import { cancelOwnedOrder } from '../services/orderLifecycle.js';
import { withOptionalTransaction } from '../services/withOptionalTransaction.js';

const router = Router();

const itemRules = [
  body('items').isArray({ min: 1 }),
  body('items.*.productId').isMongoId(),
  body('items.*.quantity').isInt({ min: 1 }),
];

const quoteRules = [
  ...itemRules,
  body('promoCode').optional().isString(),
  body('locale').optional().isIn(['en', 'ar']),
];

const placeRules = [
  ...itemRules,
  body('deliveryAddress.line1').notEmpty(),
  body('deliveryAddress.city').notEmpty(),
  body('deliveryAddress.phone').notEmpty(),
  body('deliverySlotId').isString().trim().notEmpty().withMessage('Delivery slot is required'),
  body('paymentMethod')
    .optional()
    .isIn(['cash_on_delivery'])
    .withMessage('Payment method is not supported'),
  body('promoCode').optional().isString(),
  body('notes').optional().isString(),
  body('locale').optional().isIn(['en', 'ar']),
];

function rejectInvalid(req, res) {
  const errors = validationResult(req);
  if (errors.isEmpty()) return false;
  res.status(400).json({ message: errors.array()[0].msg });
  return true;
}

function localeOf(req) {
  return req.body.locale === 'ar' ? 'ar' : 'en';
}

function placeInput(req, identity) {
  return {
    ...identity,
    items: req.body.items,
    deliveryAddress: req.body.deliveryAddress,
    promoCode: req.body.promoCode,
    notes: req.body.notes,
    locale: localeOf(req),
    deliverySlotId: req.body.deliverySlotId,
    paymentMethod: req.body.paymentMethod,
  };
}

// Registered before /:id. Guests call this during checkout with no token.
router.get('/delivery-slots', async (req, res, next) => {
  try {
    const slots = await listDeliverySlots();
    res.json(slots);
  } catch (error) {
    next(error);
  }
});

router.post('/quote', ...quoteRules, async (req, res, next) => {
  try {
    if (rejectInvalid(req, res)) return;
    const quote = await quoteOrder({
      items: req.body.items,
      promoCode: req.body.promoCode,
      locale: localeOf(req),
    });
    res.json(quote);
  } catch (error) {
    next(error);
  }
});

router.post('/guest', ...placeRules, body('guestName').trim().notEmpty().withMessage('Name required'), body('guestPhone').trim().notEmpty().isLength({ min: 8, max: 24 }), async (req, res, next) => {
  try {
    if (rejectInvalid(req, res)) return;
    const order = await withOptionalTransaction((session) =>
      placeOrder(
        placeInput(req, {
          session,
          customerId: null,
          guestName: req.body.guestName,
          guestPhone: req.body.guestPhone,
        })
      )
    );
    res.status(201).json(order);
  } catch (error) {
    next(error);
  }
});

router.get('/guest/by-phone/:phone', async (req, res, next) => {
  try {
    const phone = normalizePhone(req.params.phone);
    if (!phone) return res.status(400).json({ message: 'Phone required' });
    const orders = await Order.find({ guestPhone: phone }).sort({ createdAt: -1 }).lean();
    res.json(orders);
  } catch (error) {
    next(error);
  }
});

router.get('/guest/:id', async (req, res, next) => {
  try {
    const phone = normalizePhone(req.query.phone);
    if (!phone) return res.status(400).json({ message: 'Phone required' });
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ message: 'Order not found' });
    }
    const order = await Order.findById(req.params.id).lean();
    if (!order || order.customerId) {
      return res.status(404).json({ message: 'Order not found' });
    }
    if (normalizePhone(order.guestPhone) !== phone) {
      return res.status(404).json({ message: 'Order not found' });
    }
    res.json(order);
  } catch (error) {
    next(error);
  }
});

router.patch('/guest/:id/cancel', async (req, res, next) => {
  try {
    const phone = normalizePhone(req.body?.phone ?? req.query?.phone);
    if (!phone) return res.status(400).json({ message: 'Phone required' });
    const order = await cancelOwnedOrder({
      orderId: req.params.id,
      actor: { type: 'guest', phone },
      reason: req.body?.reason ?? req.body?.cancellationReason,
    });
    res.json(order);
  } catch (error) {
    next(error);
  }
});

router.use(authenticate, requireCustomer);

router.post('/', ...placeRules, async (req, res, next) => {
  try {
    if (rejectInvalid(req, res)) return;
    const order = await withOptionalTransaction((session) =>
      placeOrder(
        placeInput(req, {
          session,
          customerId: req.user.id,
        })
      )
    );
    await notifyOrderPlaced(req.user.id, order);
    res.status(201).json(order);
  } catch (error) {
    next(error);
  }
});

router.get('/', async (req, res, next) => {
  try {
    const orders = await Order.find({ customerId: req.user.id }).sort({ createdAt: -1 }).lean();
    res.json(orders);
  } catch (error) {
    next(error);
  }
});

router.patch('/:id/cancel', async (req, res, next) => {
  try {
    const order = await cancelOwnedOrder({
      orderId: req.params.id,
      actor: { type: 'customer', id: req.user.id },
      reason: req.body?.reason ?? req.body?.cancellationReason,
    });
    res.json(order);
  } catch (error) {
    next(error);
  }
});

router.get('/:id', async (req, res, next) => {
  try {
    const order = await Order.findOne({
      _id: req.params.id,
      customerId: req.user.id,
    }).lean();
    if (!order) return res.status(404).json({ message: 'Order not found' });
    res.json(order);
  } catch (error) {
    next(error);
  }
});

export default router;
