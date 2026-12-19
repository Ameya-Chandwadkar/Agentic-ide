'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { Stack } = require('../src/stack');

test('push and pop', () => {
  const s = new Stack().push(1).push(2);
  assert.strictEqual(s.pop(), 2);
  assert.strictEqual(s.size, 1);
});

test('peek returns the top without removing it', () => {
  const s = new Stack().push('a').push('b');
  assert.strictEqual(s.peek(), 'b');
  assert.strictEqual(s.size, 2);
});

test('peek on an empty stack throws like pop', () => {
  assert.throws(() => new Stack().peek(), /stack is empty/);
});

test('isEmpty', () => {
  const s = new Stack();
  assert.strictEqual(s.isEmpty(), true);
  s.push(1);
  assert.strictEqual(s.isEmpty(), false);
});
