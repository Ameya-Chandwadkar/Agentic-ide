'use strict';
const test = require('node:test');
const assert = require('node:assert');
const users = require('../src/users');
const { greet } = require('../src/greeting');
const { describe, summary } = require('../src/report');

test('getUser and listUserNames exist and old names are gone', () => {
  assert.strictEqual(typeof users.getUser, 'function');
  assert.strictEqual(typeof users.listUserNames, 'function');
  assert.strictEqual(users.getUsr, undefined);
  assert.strictEqual(users.listUsrNames, undefined);
});

test('greeting and report keep working', () => {
  assert.strictEqual(greet(1), 'Hello, Ada!');
  assert.strictEqual(greet(9), 'Hello, stranger!');
  assert.strictEqual(describe(2), '#2 Grace');
  assert.strictEqual(summary(), 'Ada, Grace');
});
