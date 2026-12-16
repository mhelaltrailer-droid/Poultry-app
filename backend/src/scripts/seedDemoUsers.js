import 'dotenv/config';
import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import { pathToFileURL } from 'node:url';
import { User } from '../models/User.js';
import { isBlockedSeedPassword } from '../services/orderMoney.js';

const PASSWORD_FIELDS = [
  ['appAdmin', 'DEMO_APP_ADMIN_PASSWORD'],
  ['customer', 'DEMO_CUSTOMER_PASSWORD'],
  ['legacyAdmin', 'DEMO_LEGACY_ADMIN_PASSWORD'],
];

/**
 * Demo accounts are local-only. The script refuses to run unless NODE_ENV is
 * development and ALLOW_DEMO_SEED=true, and it never falls back to 123456 / 0000.
 */
export function assertDemoSeedAllowed(env = process.env) {
  if (env.NODE_ENV !== 'development') {
    throw new Error(
      'Demo seed refused: NODE_ENV must be development. Demo admin accounts are not created outside local development.'
    );
  }
  if (env.ALLOW_DEMO_SEED !== 'true') {
    throw new Error(
      'Demo seed refused: set ALLOW_DEMO_SEED=true to confirm you want local demo accounts.'
    );
  }

  const passwords = {};
  for (const [name, key] of PASSWORD_FIELDS) {
    const password = String(env[key] ?? '');
    if (!password) {
      throw new Error(`Demo seed refused: set ${key}`);
    }
    if (isBlockedSeedPassword(password)) {
      throw new Error(
        `Demo seed refused: ${key} must not be a known weak password (123456, 0000, or ChangeMe123!).`
      );
    }
    passwords[name] = password;
  }

  return {
    passwords,
    phones: {
      appAdmin: env.DEMO_APP_ADMIN_PHONE || '01111989094',
      customer: env.DEMO_CUSTOMER_PHONE || '01157563840',
      legacyAdmin: env.DEMO_LEGACY_ADMIN_PHONE || '01550490790',
    },
  };
}

async function upsertPasswordUser({ phone, password, role, name }) {
  const passwordHash = await bcrypt.hash(password, 10);
  const existing = await User.findOne({ phone });
  if (existing) {
    existing.passwordHash = passwordHash;
    existing.name = name;
    existing.role = role;
    await existing.save();
    console.log('Updated:', phone, role);
    return;
  }
  await User.create({ phone, passwordHash, role, name });
  console.log('Created:', phone, role);
}

async function run() {
  const { passwords, phones } = assertDemoSeedAllowed();
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error('MONGODB_URI required');
    process.exit(1);
  }
  await mongoose.connect(uri);

  await upsertPasswordUser({
    phone: phones.appAdmin,
    password: passwords.appAdmin,
    role: 'app_admin',
    name: 'مسؤول التطبيق',
  });

  await upsertPasswordUser({
    phone: phones.customer,
    password: passwords.customer,
    role: 'customer',
    name: 'عميل تجريبي',
  });

  await upsertPasswordUser({
    phone: phones.legacyAdmin,
    password: passwords.legacyAdmin,
    role: 'admin',
    name: 'مسؤول (قديم)',
  });

  console.log('Demo users ready. Passwords came from the environment and were not printed.');
  await mongoose.disconnect();
}

function invokedDirectly() {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(entry).href;
}

if (invokedDirectly()) {
  run().catch((error) => {
    console.error(error.message || error);
    process.exit(1);
  });
}
