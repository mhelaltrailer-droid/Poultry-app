import 'dotenv/config';
import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import { pathToFileURL } from 'node:url';
import { User } from '../models/User.js';
import { isBlockedSeedPassword } from '../services/orderMoney.js';

/**
 * Legacy email admin. Password and email come from the environment.
 * Refuses the previously committed default password.
 */
export function assertAdminSeedAllowed(env = process.env) {
  if (env.NODE_ENV !== 'development' && env.ALLOW_ADMIN_SEED !== 'true') {
    throw new Error(
      'Admin seed refused: NODE_ENV must be development, or set ALLOW_ADMIN_SEED=true for an explicit bootstrap.'
    );
  }
  const email = String(env.ADMIN_EMAIL ?? '').trim();
  const password = String(env.ADMIN_PASSWORD ?? '');
  if (!email) throw new Error('Admin seed refused: set ADMIN_EMAIL');
  if (!password) throw new Error('Admin seed refused: set ADMIN_PASSWORD');
  if (isBlockedSeedPassword(password)) {
    throw new Error(
      'Admin seed refused: ADMIN_PASSWORD must not be a known weak password (123456, 0000, or ChangeMe123!).'
    );
  }
  return { email, password };
}

async function run() {
  const { email, password } = assertAdminSeedAllowed();
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error('MONGODB_URI required');
    process.exit(1);
  }
  await mongoose.connect(uri);

  const existing = await User.findOne({ email, role: 'admin' });
  if (existing) {
    console.log('Admin already exists:', email);
    await mongoose.disconnect();
    return;
  }

  const passwordHash = await bcrypt.hash(password, 10);
  await User.create({
    email,
    passwordHash,
    name: 'Admin',
    role: 'admin',
  });

  console.log('Admin created:', email);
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
