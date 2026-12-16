import './setupEnv.js';
import mongoose from 'mongoose';
import request from 'supertest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import app from '../src/app.js';
import { Product } from '../src/models/Product.js';
import { Order } from '../src/models/Order.js';
import { User } from '../src/models/User.js';
import { FlashOffer } from '../src/models/FlashOffer.js';
import { Promotion } from '../src/models/Promotion.js';
import { signCustomerToken, signStaffToken } from '../src/utils/jwt.js';

let mongo;
let seq = 0;

const address = {
  line1: '12 El Obour',
  city: 'Obour City',
  region: 'Seventh',
  phone: '01000000001',
};

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  if (mongo) await mongo.stop();
});

beforeEach(async () => {
  process.env.DELIVERY_FEE = '30';
  process.env.DELIVERY_SLOT_CAPACITY = '20';
  process.env.NODE_ENV = 'test';
  process.env.CORS_ORIGIN = 'http://admin.example.com';
  const collections = mongoose.connection.collections;
  for (const collection of Object.values(collections)) {
    await collection.deleteMany({});
  }
});

async function createProduct(overrides = {}) {
  seq += 1;
  return Product.create({
    name: `Chicken ${seq}`,
    nameEn: `Chicken ${seq}`,
    nameAr: `فراخ ${seq}`,
    slug: `chicken-${seq}`,
    price: 100,
    salePrice: 80,
    weightValue: 1,
    weightUnit: 'kg',
    stock: 10,
    maxOrderQty: 8,
    isActive: true,
    ...overrides,
  });
}

async function openSlot() {
  const res = await request(app).get('/api/orders/delivery-slots');
  expect(res.status).toBe(200);
  const slot = res.body.find((item) => item.isVisible && !item.isFull);
  expect(slot).toBeTruthy();
  return slot;
}

function guestPayload(product, slotId, quantity = 1, extra = {}) {
  return {
    guestName: 'Guest Buyer',
    guestPhone: '01000000001',
    items: [{ productId: String(product._id), quantity, price: 1 }],
    deliveryAddress: address,
    deliveryFee: 0,
    subtotal: 1,
    discountAmount: 50,
    total: 1,
    deliverySlotId: slotId,
    ...extra,
  };
}

async function placeGuest(product, quantity = 1, extra = {}) {
  const slot = await openSlot();
  return request(app)
    .post('/api/orders/guest')
    .send(guestPayload(product, slot.id, quantity, extra));
}

describe('delivery slots and CORS', () => {
  test('guests can list delivery slots without a token', async () => {
    const res = await request(app).get('/api/orders/delivery-slots');
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body.length).toBeGreaterThan(0);
    expect(res.body[0]).toEqual(
      expect.objectContaining({
        id: expect.any(String),
        label: expect.any(String),
        fromHour: expect.any(Number),
        toHour: expect.any(Number),
        isFull: expect.any(Boolean),
        isVisible: true,
      })
    );
    const blocked = await request(app).get('/api/orders/delivery-slots');
    expect(blocked.status).not.toBe(401);
  });

  test('a slot id is not treated as an order id', async () => {
    const slots = await request(app).get('/api/orders/delivery-slots');
    const asOrder = await request(app).get(`/api/orders/${slots.body[0].id}`);
    expect(asOrder.status).toBe(401);
  });

  test('CORS allowlist rejects unknown browser origins', async () => {
    const denied = await request(app).get('/health').set('Origin', 'https://evil.example');
    expect(denied.status).toBe(200);
    expect(denied.headers['access-control-allow-origin']).toBeUndefined();

    const allowed = await request(app).get('/health').set('Origin', 'http://admin.example.com');
    expect(allowed.headers['access-control-allow-origin']).toBe('http://admin.example.com');
    expect(allowed.headers['access-control-allow-credentials']).toBe('true');
  });

  test('development with an empty allowlist permits localhost only', async () => {
    process.env.NODE_ENV = 'development';
    process.env.CORS_ORIGIN = '';
    const local = await request(app).get('/health').set('Origin', 'http://localhost:54321');
    expect(local.headers['access-control-allow-origin']).toBe('http://localhost:54321');
    const remote = await request(app).get('/health').set('Origin', 'https://evil.example');
    expect(remote.headers['access-control-allow-origin']).toBeUndefined();
    process.env.NODE_ENV = 'test';
    process.env.CORS_ORIGIN = 'http://admin.example.com';
  });
});

describe('checkout pricing, stock, and payment', () => {
  test('quote and checkout ignore client money and charge the server total', async () => {
    const product = await createProduct();
    const slot = await openSlot();
    const items = [{ productId: String(product._id), quantity: 2, price: 1 }];

    const quote = await request(app).post('/api/orders/quote').send({
      items,
      deliveryFee: 0,
      subtotal: 1,
      total: 1,
    });
    expect(quote.status).toBe(200);
    expect(quote.body.subtotal).toBe(160);
    expect(quote.body.deliveryFee).toBe(30);
    expect(quote.body.discountAmount).toBe(0);
    expect(quote.body.total).toBe(190);
    expect(quote.body.paymentMethod).toBe('cash_on_delivery');
    expect(quote.body.items[0].price).toBe(80);

    const placed = await request(app)
      .post('/api/orders/guest')
      .send(guestPayload(product, slot.id, 2));
    expect(placed.status).toBe(201);
    expect(placed.body.subtotal).toBe(160);
    expect(placed.body.deliveryFee).toBe(30);
    expect(placed.body.total).toBe(190);
    expect(placed.body.paymentMethod).toBe('cash_on_delivery');
    expect(placed.body.paymentStatus).toBe('unpaid');
    expect(placed.body.deliverySlot.id).toBe(slot.id);
    expect(placed.body.deliverySlot.label).toBe(slot.label);
    expect(placed.body.items).toHaveLength(1);
    expect(placed.body.items[0].quantity).toBe(2);
    expect(placed.body.items[0].price).toBe(80);

    const fresh = await Product.findById(product._id);
    expect(fresh.stock).toBe(8);
  });

  test('duplicate product lines are merged before stock is checked', async () => {
    const product = await createProduct({ stock: 5, maxOrderQty: 8 });
    const tooMany = await placeGuest(product, 1, {
      items: [
        { productId: String(product._id), quantity: 3 },
        { productId: String(product._id), quantity: 3 },
      ],
    });
    expect(tooMany.status).toBe(400);
    expect((await Product.findById(product._id)).stock).toBe(5);

    const product2 = await createProduct({ stock: 10, maxOrderQty: 8, salePrice: 40, price: 50 });
    const merged = await placeGuest(product2, 1, {
      items: [
        { productId: String(product2._id), quantity: 2, price: 1 },
        { productId: String(product2._id), quantity: 3, price: 1 },
      ],
    });
    expect(merged.status).toBe(201);
    expect(merged.body.items).toHaveLength(1);
    expect(merged.body.items[0].quantity).toBe(5);
    expect(merged.body.items[0].price).toBe(40);
    expect(merged.body.subtotal).toBe(200);
    expect(merged.body.total).toBe(230);
    expect((await Product.findById(product2._id)).stock).toBe(5);
  });

  test('concurrent orders cannot oversell the last unit', async () => {
    const product = await createProduct({ stock: 1, salePrice: 25, price: 30 });
    const slot = await openSlot();
    const payload = guestPayload(product, slot.id, 1);
    const [first, second] = await Promise.all([
      request(app).post('/api/orders/guest').send({ ...payload, guestPhone: '01000000011' }),
      request(app).post('/api/orders/guest').send({ ...payload, guestPhone: '01000000022' }),
    ]);
    const statuses = [first.status, second.status].sort();
    expect(statuses).toEqual([201, 400]);
    expect((await Product.findById(product._id)).stock).toBe(0);
    expect(await Order.countDocuments()).toBe(1);
  });

  test('a full delivery slot is rejected and does not take stock', async () => {
    process.env.DELIVERY_SLOT_CAPACITY = '1';
    const product = await createProduct({ stock: 4 });
    const slot = await openSlot();
    const first = await request(app).post('/api/orders/guest').send(guestPayload(product, slot.id, 1));
    expect(first.status).toBe(201);
    const second = await request(app)
      .post('/api/orders/guest')
      .send(guestPayload(product, slot.id, 1, { guestPhone: '01000000099' }));
    expect(second.status).toBe(400);
    expect(second.body.message).toMatch(/full/i);
    expect((await Product.findById(product._id)).stock).toBe(3);
  });

  test('unsupported payment methods are rejected', async () => {
    const product = await createProduct();
    const res = await placeGuest(product, 1, { paymentMethod: 'card' });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/payment method/i);
    expect((await Product.findById(product._id)).stock).toBe(10);
  });
});

describe('flash offers and promos', () => {
  test('charges the flash price and increments totalUsed within the limit', async () => {
    const product = await createProduct({ salePrice: 80, price: 100, stock: 6 });
    const offer = await FlashOffer.create({
      title: 'Morning deal',
      productIds: [product._id],
      originalPrice: 80,
      discountedPrice: 50,
      startsAt: new Date(Date.now() - 60_000),
      endsAt: new Date(Date.now() + 60 * 60_000),
      maxQtyPerOrder: 2,
      totalAvailable: 3,
      totalUsed: 0,
      isEnabled: true,
    });

    const placed = await placeGuest(product, 2);
    expect(placed.status).toBe(201);
    expect(placed.body.items[0].price).toBe(50);
    expect(placed.body.items[0].listPrice).toBe(80);
    expect(String(placed.body.items[0].flashOfferId)).toBe(String(offer._id));
    expect(placed.body.subtotal).toBe(100);
    expect(placed.body.deliveryFee).toBe(30);
    expect(placed.body.total).toBe(130);
    expect((await FlashOffer.findById(offer._id)).totalUsed).toBe(2);

    const overMax = await placeGuest(product, 3);
    expect(overMax.status).toBe(201);
    expect(overMax.body.items[0].price).toBe(80);
    expect((await FlashOffer.findById(offer._id)).totalUsed).toBe(2);
  });

  test('promo discount is computed on the server and the usage limit is atomic', async () => {
    const product = await createProduct({ salePrice: 80, price: 100, stock: 5 });
    const promo = await Promotion.create({
      code: 'SAVE10',
      discountType: 'percent',
      discountValue: 10,
      minOrderAmount: 0,
      isActive: true,
      usageLimit: 1,
      usageCount: 0,
    });
    const slot = await openSlot();
    const body = guestPayload(product, slot.id, 1, { promoCode: 'save10' });
    const first = await request(app).post('/api/orders/guest').send(body);
    expect(first.status).toBe(201);
    expect(first.body.subtotal).toBe(80);
    expect(first.body.discountAmount).toBe(8);
    expect(first.body.total).toBe(102);
    expect(first.body.promoCode).toBe('SAVE10');

    const second = await request(app)
      .post('/api/orders/guest')
      .send({ ...body, guestPhone: '01000000077' });
    expect(second.status).toBe(400);
    expect(second.body.message).toMatch(/limit/i);
    expect((await Promotion.findById(promo._id)).usageCount).toBe(1);
    expect((await Product.findById(product._id)).stock).toBe(4);
  });
});

describe('cancellation and status transitions', () => {
  test('guest fetch and cancel require the owning phone and restore stock once', async () => {
    const product = await createProduct({ stock: 6, salePrice: 80, price: 100 });
    const offer = await FlashOffer.create({
      title: 'Cancel me',
      productIds: [product._id],
      originalPrice: 80,
      discountedPrice: 40,
      startsAt: new Date(Date.now() - 60_000),
      endsAt: new Date(Date.now() + 60 * 60_000),
      maxQtyPerOrder: 4,
      totalAvailable: 4,
      totalUsed: 0,
      isEnabled: true,
    });
    const promo = await Promotion.create({
      code: 'HALF',
      discountType: 'fixed',
      discountValue: 10,
      isActive: true,
      usageLimit: 5,
      usageCount: 0,
    });
    const placed = await placeGuest(product, 2, { promoCode: 'HALF' });
    expect(placed.status).toBe(201);
    const orderId = placed.body._id;

    const listed = await request(app).get('/api/orders/guest/by-phone/01000000001');
    expect(listed.status).toBe(200);
    expect(listed.body.some((order) => order._id === orderId)).toBe(true);

    const wrong = await request(app).get(`/api/orders/guest/${orderId}`).query({ phone: '01000000002' });
    expect(wrong.status).toBe(404);

    const fetched = await request(app)
      .get(`/api/orders/guest/${orderId}`)
      .query({ phone: '01000000001' });
    expect(fetched.status).toBe(200);
    expect(fetched.body.orderNumber).toBe(placed.body.orderNumber);
    expect(fetched.body.items[0].price).toBe(40);

    const missingReason = await request(app)
      .patch(`/api/orders/guest/${orderId}/cancel`)
      .send({ phone: '01000000001', reason: '   ' });
    expect(missingReason.status).toBe(400);
    expect((await Product.findById(product._id)).stock).toBe(4);

    const stranger = await request(app)
      .patch(`/api/orders/guest/${orderId}/cancel`)
      .send({ phone: '01000000002', reason: 'not mine' });
    expect(stranger.status).toBe(404);
    expect((await Product.findById(product._id)).stock).toBe(4);

    const [once, twice] = await Promise.all([
      request(app)
        .patch(`/api/orders/guest/${orderId}/cancel`)
        .send({ phone: '01000000001', reason: 'Changed my mind' }),
      request(app)
        .patch(`/api/orders/guest/${orderId}/cancel`)
        .send({ phone: '01000000001', reason: 'Changed my mind' }),
    ]);
    expect([once.status, twice.status].every((status) => status === 200)).toBe(true);
    expect((await Product.findById(product._id)).stock).toBe(6);
    expect((await FlashOffer.findById(offer._id)).totalUsed).toBe(0);
    expect((await Promotion.findById(promo._id)).usageCount).toBe(0);
    const cancelled = await Order.findById(orderId);
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.stockRestored).toBe(true);
    expect(cancelled.cancellationReason).toBe('Changed my mind');
  });

  test('a customer can cancel only their own pending order', async () => {
    const owner = await User.create({ phone: '01011111111', name: 'Owner', role: 'customer' });
    const other = await User.create({ phone: '01022222222', name: 'Other', role: 'customer' });
    const ownerToken = signCustomerToken({ userId: String(owner._id), phone: owner.phone });
    const otherToken = signCustomerToken({ userId: String(other._id), phone: other.phone });
    const product = await createProduct({ stock: 3, salePrice: 10, price: 12 });
    const slot = await openSlot();
    const placed = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        items: [{ productId: String(product._id), quantity: 1 }],
        deliveryAddress: address,
        deliveryFee: 0,
        total: 1,
        deliverySlotId: slot.id,
      });
    expect(placed.status).toBe(201);
    expect(placed.body.total).toBe(40);
    expect(placed.body.customerId).toBe(String(owner._id));

    const stolen = await request(app)
      .patch(`/api/orders/${placed.body._id}/cancel`)
      .set('Authorization', `Bearer ${otherToken}`)
      .send({ reason: 'nope' });
    expect(stolen.status).toBe(404);
    expect((await Product.findById(product._id)).stock).toBe(2);

    const cancelled = await request(app)
      .patch(`/api/orders/${placed.body._id}/cancel`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ reason: 'Cancelled by customer' });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.status).toBe('cancelled');
    expect((await Product.findById(product._id)).stock).toBe(3);
  });

  test('admin status changes cannot skip or leave a terminal state, and cancel needs a reason', async () => {
    const product = await createProduct({ stock: 5, salePrice: 15, price: 20 });
    const placed = await placeGuest(product, 1);
    expect(placed.status).toBe(201);
    const id = placed.body._id;
    const admin = signStaffToken({
      userId: new mongoose.Types.ObjectId().toString(),
      role: 'admin',
    });
    const patch = (body) =>
      request(app)
        .patch(`/api/admin/orders/${id}/status`)
        .set('Authorization', `Bearer ${admin}`)
        .send(body);

    const jump = await patch({ status: 'delivered' });
    expect(jump.status).toBe(409);
    expect((await Order.findById(id)).status).toBe('pending');
    expect((await Product.findById(product._id)).stock).toBe(4);

    const noReason = await patch({ status: 'cancelled', cancellationReason: '' });
    expect(noReason.status).toBe(400);
    expect((await Order.findById(id)).status).toBe('pending');
    expect((await Product.findById(product._id)).stock).toBe(4);

    expect((await patch({ status: 'confirmed' })).status).toBe(200);
    expect((await patch({ status: 'preparing' })).status).toBe(200);
    expect((await patch({ status: 'on_the_way' })).status).toBe(200);
    expect((await patch({ status: 'delivered' })).status).toBe(200);

    const afterDelivery = await patch({
      status: 'cancelled',
      cancellationReason: 'too late',
    });
    expect(afterDelivery.status).toBe(409);
    expect((await Order.findById(id)).status).toBe('delivered');
    expect((await Product.findById(product._id)).stock).toBe(4);

    const other = await placeGuest(product, 1);
    const adminCancel = await request(app)
      .patch(`/api/admin/orders/${other.body._id}/status`)
      .set('Authorization', `Bearer ${admin}`)
      .send({ status: 'cancelled', cancellationReason: 'Out of stock at the shop' });
    expect(adminCancel.status).toBe(200);
    expect(adminCancel.body.status).toBe('cancelled');
    expect((await Product.findById(product._id)).stock).toBe(4);
  });

  test('customer cannot cancel after the order is preparing', async () => {
    const user = await User.create({ phone: '01033333333', name: 'Later', role: 'customer' });
    const token = signCustomerToken({ userId: String(user._id), phone: user.phone });
    const admin = signStaffToken({
      userId: new mongoose.Types.ObjectId().toString(),
      role: 'ops_admin',
    });
    const product = await createProduct({ stock: 2, salePrice: 10, price: 10 });
    const slot = await openSlot();
    const placed = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({
        items: [{ productId: String(product._id), quantity: 1 }],
        deliveryAddress: address,
        deliverySlotId: slot.id,
      });
    expect(placed.status).toBe(201);
    expect((await request(app)
      .patch(`/api/admin/orders/${placed.body._id}/status`)
      .set('Authorization', `Bearer ${admin}`)
      .send({ status: 'confirmed' })).status).toBe(200);
    expect((await request(app)
      .patch(`/api/admin/orders/${placed.body._id}/status`)
      .set('Authorization', `Bearer ${admin}`)
      .send({ status: 'preparing' })).status).toBe(200);

    const cancel = await request(app)
      .patch(`/api/orders/${placed.body._id}/cancel`)
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'too late' });
    expect(cancel.status).toBe(409);
    expect((await Product.findById(product._id)).stock).toBe(1);
  });
});
