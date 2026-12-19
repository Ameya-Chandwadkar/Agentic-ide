'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { average, max } = require('../src/stats');

test('average of several numbers', () => {
  assert.strictEqual(average([2, 4, 6]), 4);
});

test('average of one number', () => {
  assert.strictEqual(average([7]), 7);
});

test('average of an empty list is 0', () => {
  assert.strictEqual(average([]), 0);
});

test('max', () => {
  assert.strictEqual(max([3, 9, 2]), 9);
  assert.strictEqual(max([]), undefined);
});
