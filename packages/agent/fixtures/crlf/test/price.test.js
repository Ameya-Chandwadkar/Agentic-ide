'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { discounted } = require('../src/price');

test('10% off 200 is 180', () => {
  assert.strictEqual(discounted(200, 10), 180);
});

test('25% off 19.99', () => {
  assert.strictEqual(discounted(19.99, 25), 14.99);
});

test('no discount', () => {
  assert.strictEqual(discounted(50, 0), 50);
});
