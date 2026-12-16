const test = require('node:test');
const assert = require('node:assert/strict');

const prisma = require('../src/lib/prisma');
const orderGroupService = require('../src/services/order-group.service');

test('parsePositiveOrderQuantity accepts omitted, positive integers, and positive integer strings', () => {
  assert.equal(orderGroupService.parsePositiveOrderQuantity(undefined), 1);
  assert.equal(orderGroupService.parsePositiveOrderQuantity(null), 1);
  assert.equal(orderGroupService.parsePositiveOrderQuantity(1), 1);
  assert.equal(orderGroupService.parsePositiveOrderQuantity(5), 5);
  assert.equal(orderGroupService.parsePositiveOrderQuantity('1'), 1);
  assert.equal(orderGroupService.parsePositiveOrderQuantity(' 12 '), 12);
});

test('parsePositiveOrderQuantity rejects negative, zero, fractional, and non-numeric values', () => {
  const invalidValues = [
    -1,
    -11,
    -11.195,
    0,
    0.5,
    1.5,
    NaN,
    Infinity,
    -Infinity,
    '',
    '0',
    '-1',
    '-11.195',
    '1.5',
    '1e2',
    true,
    false,
    {},
    []
  ];

  for (const value of invalidValues) {
    assert.equal(
      orderGroupService.parsePositiveOrderQuantity(value),
      null,
      `Expected ${JSON.stringify(value)} to be rejected`
    );
  }
});

test('createOrder rejects negative, zero, and fractional quantities before any database write', async () => {
  const originalFindUnique = prisma.orderGroup.findUnique;
  const originalTransaction = prisma.$transaction;
  let dbTouched = false;

  prisma.orderGroup.findUnique = async () => {
    dbTouched = true;
    return null;
  };
  prisma.$transaction = async () => {
    dbTouched = true;
    throw new Error('Transaction must not run for invalid quantity');
  };

  try {
    for (const badQty of [-1, -11.195, 0, 1.5, '-1', '0']) {
      await assert.rejects(
        () =>
          orderGroupService.createOrder({
            userId: 'user-1',
            items: [
              {
                bundleId: 'bundle-1',
                recipientPhone: '0548362514',
                quantity: badQty
              }
            ],
            idempotencyKey: `probe-${String(badQty)}`
          }),
        /INVALID_QUANTITY/
      );
    }
    assert.equal(dbTouched, false, 'Invalid quantities should fail before touching the database');
  } finally {
    prisma.orderGroup.findUnique = originalFindUnique;
    prisma.$transaction = originalTransaction;
  }
});
