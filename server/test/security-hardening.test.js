const test = require('node:test');
const assert = require('node:assert/strict');

const prisma = require('../src/lib/prisma');
const walletController = require('../src/controllers/wallet.controller');
const orderController = require('../src/controllers/order.controller');
const orderGroupService = require('../src/services/order-group.service');
const walletService = require('../src/services/wallet.service');
const tenantRouter = require('../src/routes/tenant.routes');
const paystackRouter = require('../src/routes/paystack.routes');
const paystackService = require('../src/services/paystack.service');

function makeRes() {
  const res = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    }
  };
  return res;
}

function getRouteHandler(router, method, path) {
  const layer = router.stack.find(
    (entry) => entry.route && entry.route.path === path && entry.route.methods[method]
  );
  assert.ok(layer, `Expected ${method.toUpperCase()} ${path} route`);
  return layer.route.stack[layer.route.stack.length - 1].handle;
}

test('wallet transfer rejects NaN, Infinity, zero, negative, and self-transfers', async () => {
  const originalFindUser = prisma.user.findUnique;
  prisma.user.findUnique = async ({ where }) => ({
    id: 'user-1',
    email: where.email,
    wallet: { id: 'wallet-1', balance: 100 }
  });

  try {
    for (const badAmount of [NaN, Infinity, -Infinity, -10, 0, 'abc', null, undefined]) {
      const res = makeRes();
      await walletController.transfer(
        {
          user: { id: 'user-1', email: 'a@example.com', role: 'AGENT' },
          body: { recipientEmail: 'b@example.com', amount: badAmount }
        },
        res,
        (err) => {
          throw err;
        }
      );
      assert.equal(res.statusCode, 400, `Expected 400 for amount=${String(badAmount)}`);
    }

    // Self-transfer check
    const selfRes = makeRes();
    await walletController.transfer(
      {
        user: { id: 'user-1', email: 'a@example.com', role: 'AGENT' },
        body: { recipientEmail: 'a@example.com', amount: 10 }
      },
      selfRes,
      (err) => {
        throw err;
      }
    );
    assert.equal(selfRes.statusCode, 400);
    assert.match(selfRes.body.error, /own account/i);
  } finally {
    prisma.user.findUnique = originalFindUser;
  }
});

test('wallet transfer blocks frozen sender wallets with 403', async () => {
  const originalFindUser = prisma.user.findUnique;
  const originalTransaction = prisma.$transaction;
  let recipientCredited = false;

  prisma.user.findUnique = async () => ({
    id: 'user-2',
    email: 'b@example.com',
    wallet: { id: 'wallet-2', balance: 0 }
  });
  prisma.$transaction = async (fn) =>
    fn({
      wallet: {
        findUnique: async () => ({ id: 'wallet-1', balance: 500, isFrozen: true }),
        update: async () => {
          recipientCredited = true;
        }
      },
      $executeRaw: async () => 1,
      transaction: { create: async () => {} }
    });

  try {
    const res = makeRes();
    await walletController.transfer(
      {
        user: { id: 'user-1', email: 'a@example.com', role: 'AGENT' },
        body: { recipientEmail: 'b@example.com', amount: 25 }
      },
      res,
      (err) => {
        throw err;
      }
    );
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, 'WALLET_FROZEN');
    assert.equal(recipientCredited, false);
  } finally {
    prisma.user.findUnique = originalFindUser;
    prisma.$transaction = originalTransaction;
  }
});

test('orderGroupService.cancelOrder aborts without refunding when concurrent update claims an item first', async () => {
  const originalFindFirst = prisma.orderGroup.findFirst;
  const originalTransaction = prisma.$transaction;
  const originalCreditWallet = walletService.creditWallet;
  let refunded = false;

  prisma.orderGroup.findFirst = async () => ({
    id: 'group-1',
    displayId: 'ORD-000100',
    userId: 'user-1',
    totalAmount: 12.3,
    walletDeducted: true,
    items: [{ id: 'item-1', status: 'PENDING' }]
  });
  prisma.$transaction = async (fn) =>
    fn({
      orderItem: { updateMany: async () => ({ count: 0 }) },
      orderGroup: { updateMany: async () => ({ count: 1 }) },
      auditLog: { create: async () => {} }
    });
  walletService.creditWallet = async () => {
    refunded = true;
  };

  try {
    await assert.rejects(
      () => orderGroupService.cancelOrder('group-1', 'user-1'),
      /Cannot cancel order/
    );
    assert.equal(refunded, false);
  } finally {
    prisma.orderGroup.findFirst = originalFindFirst;
    prisma.$transaction = originalTransaction;
    walletService.creditWallet = originalCreditWallet;
  }
});

test('orderController.cancelOrder returns 409 without refunding when atomic CAS fails', async () => {
  const originalFindOrder = prisma.order.findFirst;
  const originalFindWallet = prisma.wallet.findUnique;
  const originalTransaction = prisma.$transaction;
  let walletIncremented = false;

  prisma.order.findFirst = async () => ({
    id: 'order-1',
    reference: 'ORD-ABC123',
    userId: 'user-1',
    status: 'PENDING',
    totalPrice: 10
  });
  prisma.wallet.findUnique = async () => ({ id: 'wallet-1', balance: 0 });
  prisma.$transaction = async (fn) =>
    fn({
      order: { updateMany: async () => ({ count: 0 }) },
      wallet: {
        update: async () => {
          walletIncremented = true;
        }
      },
      transaction: { create: async () => {} }
    });

  try {
    const res = makeRes();
    await orderController.cancelOrder(
      { params: { id: 'order-1' }, user: { id: 'user-1' } },
      res,
      (err) => {
        throw err;
      }
    );
    assert.equal(res.statusCode, 409);
    assert.equal(walletIncremented, false);
  } finally {
    prisma.order.findFirst = originalFindOrder;
    prisma.wallet.findUnique = originalFindWallet;
    prisma.$transaction = originalTransaction;
  }
});

test('tenant hierarchy, prices, and stats routes block non-admin cross-tenant access with 403', async () => {
  for (const path of ['/:id/hierarchy', '/:id/prices', '/:id/stats']) {
    const handler = getRouteHandler(tenantRouter, 'get', path);
    const res = makeRes();
    await handler(
      {
        params: { id: 'tenant-other' },
        user: { id: 'user-1', role: 'AGENT', tenantId: 'tenant-own' }
      },
      res,
      (err) => {
        throw err;
      }
    );
    assert.equal(res.statusCode, 403, `Expected 403 for GET ${path}`);
  }
});

test('paystack verify blocks another user from verifying someone else pending KDP_ reference', async () => {
  const originalFindPending = prisma.pendingPayment.findUnique;
  const originalVerify = paystackService.verifyPayment;
  let paystackCalled = false;

  prisma.pendingPayment.findUnique = async () => ({
    reference: 'KDP_123456',
    userId: 'victim-user',
    amount: 50
  });
  paystackService.verifyPayment = async () => {
    paystackCalled = true;
    return { success: true, amount: 51, metadata: {} };
  };

  try {
    const handler = getRouteHandler(paystackRouter, 'get', '/verify/:reference');
    const res = makeRes();
    await handler(
      {
        params: { reference: 'KDP_123456' },
        user: { id: 'attacker-user', role: 'AGENT' }
      },
      res,
      (err) => {
        throw err;
      }
    );
    assert.equal(res.statusCode, 403);
    assert.equal(paystackCalled, false);
  } finally {
    prisma.pendingPayment.findUnique = originalFindPending;
    paystackService.verifyPayment = originalVerify;
  }
});

test('storefrontService.updateStore strips non-allowlisted internal fields', async () => {
  const storefrontService = require('../src/services/storefront.service');
  const originalFind = prisma.storefront.findUnique;
  const originalUpdate = prisma.storefront.update;
  const originalAudit = prisma.auditLog.create;
  let capturedData = null;

  prisma.storefront.findUnique = async () => ({ id: 'store-1', ownerId: 'user-1', name: 'Old' });
  prisma.storefront.update = async ({ data }) => {
    capturedData = data;
    return { id: 'store-1', ...data };
  };
  prisma.auditLog.create = async () => ({});

  try {
    await storefrontService.updateStore('store-1', 'user-1', {
      name: 'New Store',
      totalOrders: 999999,
      totalRevenue: 999999,
      viewCount: 50000,
      paystackEnabled: false,
      status: 'ACTIVE',
      suspendedReason: null
    });
    assert.deepEqual(capturedData, { name: 'New Store' });
  } finally {
    prisma.storefront.findUnique = originalFind;
    prisma.storefront.update = originalUpdate;
    prisma.auditLog.create = originalAudit;
  }
});

test('pricing and paystack initialize reject NaN, Infinity, and non-positive values', async () => {
  const storefrontRouter = require('../src/routes/storefront.routes');
  const storefrontPriceHandler = getRouteHandler(storefrontRouter, 'put', '/:id/prices/:bundleId');
  const tenantPriceHandler = getRouteHandler(tenantRouter, 'put', '/:id/prices');
  const paystackInitHandler = getRouteHandler(paystackRouter, 'post', '/initialize');

  for (const bad of [NaN, Infinity, -Infinity, -5, 0, 'abc']) {
    const r1 = makeRes();
    await storefrontPriceHandler(
      { params: { id: 's1', bundleId: 'b1' }, user: { id: 'u1' }, body: { sellingPrice: bad } },
      r1,
      (err) => { throw err; }
    );
    assert.equal(r1.statusCode, 400);

    const r2 = makeRes();
    await tenantPriceHandler(
      { params: { id: 't1' }, user: { id: 'u1', role: 'ADMIN' }, body: { bundleId: 'b1', role: 'AGENT', price: bad } },
      r2,
      (err) => { throw err; }
    );
    assert.equal(r2.statusCode, 400);

    const r3 = makeRes();
    await paystackInitHandler(
      { user: { id: 'u1', email: 'u@example.com' }, body: { amount: bad }, headers: {}, protocol: 'https', get: () => 'example.com' },
      r3,
      (err) => { throw err; }
    );
    assert.equal(r3.statusCode, 400);
  }
});

test('paystack verifyWebhookSignature rejects missing, wrong-length, and mismatched signatures', () => {
  const crypto = require('crypto');
  const prevKey = process.env.PAYSTACK_SECRET_KEY;
  process.env.PAYSTACK_SECRET_KEY = 'sk_test_unit_secret_only';
  try {
    const payload = JSON.stringify({ event: 'charge.success' });
    const validSig = crypto.createHmac('sha512', process.env.PAYSTACK_SECRET_KEY).update(payload).digest('hex');
    assert.equal(paystackService.verifyWebhookSignature(payload, validSig), true);
    assert.equal(paystackService.verifyWebhookSignature(payload, ''), false);
    assert.equal(paystackService.verifyWebhookSignature(payload, null), false);
    assert.equal(paystackService.verifyWebhookSignature(payload, 'short'), false);
    assert.equal(paystackService.verifyWebhookSignature(payload, '0'.repeat(validSig.length)), false);
  } finally {
    if (prevKey === undefined) delete process.env.PAYSTACK_SECRET_KEY;
    else process.env.PAYSTACK_SECRET_KEY = prevKey;
  }
});

test('profitPayoutService.cancelWithdrawal fails cleanly when concurrent approval claims PENDING status', async () => {
  const profitPayoutService = require('../src/services/profit-payout.service');
  const originalFind = prisma.agentPayout.findUnique;
  const originalUpdateMany = prisma.agentPayout.updateMany;

  prisma.agentPayout.findUnique = async () => ({ id: 'payout-1', userId: 'user-1', status: 'PENDING' });
  prisma.agentPayout.updateMany = async () => ({ count: 0 });

  try {
    await assert.rejects(
      () => profitPayoutService.cancelWithdrawal('user-1', 'payout-1'),
      /Can only cancel pending requests/
    );
  } finally {
    prisma.agentPayout.findUnique = originalFind;
    prisma.agentPayout.updateMany = originalUpdateMany;
  }
});

test('authController.resetPassword enforces strong password policy and updates passwordChangedAt', async () => {
  const authController = require('../src/controllers/auth.controller');
  const originalFindFirst = prisma.user.findFirst;
  const originalUpdate = prisma.user.update;
  let capturedUpdate = null;

  prisma.user.findFirst = async () => ({ id: 'user-1', email: 'u@example.com' });
  prisma.user.update = async ({ data }) => {
    capturedUpdate = data;
    return { id: 'user-1' };
  };

  try {
    const weakRes = makeRes();
    await authController.resetPassword(
      { body: { token: 'abc', password: 'weak' } },
      weakRes,
      (err) => { throw err; }
    );
    assert.equal(weakRes.statusCode, 400);

    const okRes = makeRes();
    await authController.resetPassword(
      { body: { token: 'abc', password: 'StrongPass1' } },
      okRes,
      (err) => { throw err; }
    );
    assert.equal(okRes.statusCode, 200);
    assert.ok(capturedUpdate.passwordChangedAt instanceof Date);
    assert.equal(capturedUpdate.resetToken, null);
  } finally {
    prisma.user.findFirst = originalFindFirst;
    prisma.user.update = originalUpdate;
  }
});


