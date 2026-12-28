import assert from 'node:assert/strict';
import { test } from 'node:test';
import { toItems, totalPaise } from '../src/cart.js';

const products = [
  { id: 1, pricePaise: 9900 },
  { id: 2, pricePaise: 49900 },
];

test('turns the cart into order items and skips zero quantities', () => {
  assert.deepEqual(toItems({ 1: 2, 2: 0 }), [{ productId: 1, quantity: 2 }]);
  assert.deepEqual(toItems({}), []);
});

test('adds up the total', () => {
  assert.equal(totalPaise({ 1: 2, 2: 1 }, products), 69700);
  assert.equal(totalPaise({}, products), 0);
});
