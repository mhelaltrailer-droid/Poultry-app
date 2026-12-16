import mongoose from 'mongoose';

export function isTransactionNotSupported(error) {
  const msg = String(error?.message || error).toLowerCase();
  return (
    msg.includes('transaction numbers are only allowed') ||
    msg.includes('replica set member') ||
    msg.includes('mongos')
  );
}

async function abortQuietly(session) {
  try {
    await session.abortTransaction();
  } catch {
    // Never started, or already aborted.
  }
}

/**
 * Run `work(session)` inside a transaction when the server is a replica set.
 * Standalone MongoDB (local docker mongo:7, and the default memory server)
 * rejects transactions; in that case the work runs again without a session.
 * Stock, flash usage, and promo usage still use conditional updates, so the
 * fallback cannot oversell.
 */
export async function withOptionalTransaction(work) {
  const session = await mongoose.startSession();
  let fallback = false;
  try {
    try {
      session.startTransaction();
    } catch (error) {
      if (!isTransactionNotSupported(error)) throw error;
      fallback = true;
    }
    if (!fallback) {
      try {
        const result = await work(session);
        await session.commitTransaction();
        return result;
      } catch (error) {
        await abortQuietly(session);
        if (!isTransactionNotSupported(error)) throw error;
        fallback = true;
      }
    }
  } finally {
    session.endSession();
  }
  return work(null);
}
