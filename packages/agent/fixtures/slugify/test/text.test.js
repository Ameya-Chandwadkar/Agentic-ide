'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { titleCase, slugify } = require('../src/text');

test('titleCase still works', () => {
  assert.strictEqual(titleCase('hello big world'), 'Hello Big World');
});

test('slugify lowercases and joins words with dashes', () => {
  assert.strictEqual(slugify('Hello Big World'), 'hello-big-world');
});

test('slugify drops punctuation and collapses whitespace', () => {
  assert.strictEqual(slugify('  Hello,   World!  '), 'hello-world');
});

test('slugify of empty or symbol-only input is empty', () => {
  assert.strictEqual(slugify(''), '');
  assert.strictEqual(slugify('!!!'), '');
});
