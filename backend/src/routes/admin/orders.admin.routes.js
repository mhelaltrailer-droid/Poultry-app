import { Router } from 'express';
import { body, validationResult } from 'express-validator';
import { Order } from '../../models/Order.js';
import { User } from '../../models/User.js';
import { sendPushToUser } from '../../services/notification.service.js';
import { ORDER_STATUSES, transitionOrderStatus } from '../../services/orderLifecycle.js';

const router = Router();

const STATUSES = ORDER_STATUSES;

router.get('/', async (req, res, next) => {
  try {
    const { status } = req.query;
    const filter = {};
    if (status && STATUSES.includes(status)) filter.status = status;
    const orders = await Order.find(filter)
      .populate('customerId', 'phone name email')
      .sort({ createdAt: -1 })
      .lean();
    res.json(orders);
  } catch (e) {
    next(e);
  }
});

router.get('/:id', async (req, res, next) => {
  try {
    const order = await Order.findById(req.params.id)
      .populate('customerId', 'phone name email addresses')
      .lean();
    if (!order) return res.status(404).json({ message: 'Not found' });
    res.json(order);
  } catch (e) {
    next(e);
  }
});

router.patch(
  '/:id/status',
  body('status').isIn(STATUSES),
  body('cancellationReason').optional().isString().trim(),
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ message: errors.array()[0].msg });
      }
      const nextStatus = req.body.status;
      const cancellationReason = req.body.cancellationReason;
      const order = await transitionOrderStatus({
        orderId: req.params.id,
        nextStatus,
        cancellationReason,
      });

      const user = await User.findById(order.customerId);
      const labels = {
        pending: 'Pending',
        confirmed: 'Confirmed',
        preparing: 'Preparing',
        on_the_way: 'On the way',
        delivered: 'Delivered',
        cancelled: 'Cancelled',
      };
      await sendPushToUser(
        user?.fcmTokens || [],
        'Order update',
        `Order ${order.orderNumber} is now: ${labels[order.status]}`,
        { orderId: order._id.toString(), type: 'order_status', status: order.status }
      );

      res.json(order);
    } catch (e) {
      next(e);
    }
  }
);

router.patch(
  '/:id/delivery',
  body('assignedDelivery').isString().trim().notEmpty(),
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ message: errors.array()[0].msg });
      }
      const order = await Order.findByIdAndUpdate(
        req.params.id,
        { assignedDelivery: req.body.assignedDelivery },
        { new: true }
      );
      if (!order) return res.status(404).json({ message: 'Not found' });
      res.json(order);
    } catch (e) {
      next(e);
    }
  }
);

export default router;
