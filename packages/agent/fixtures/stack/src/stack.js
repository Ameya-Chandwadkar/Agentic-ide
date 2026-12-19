'use strict';

class Stack {
  constructor() {
    this.items = [];
  }

  push(value) {
    this.items.push(value);
    return this;
  }

  pop() {
    if (this.items.length === 0) throw new Error('stack is empty');
    return this.items.pop();
  }

  get size() {
    return this.items.length;
  }
}

module.exports = { Stack };
