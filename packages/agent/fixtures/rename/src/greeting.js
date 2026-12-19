'use strict';
const { getUsr } = require('./users');

function greet(id) {
  const user = getUsr(id);
  return user ? `Hello, ${user.name}!` : 'Hello, stranger!';
}

module.exports = { greet };
