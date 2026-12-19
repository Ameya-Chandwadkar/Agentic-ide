'use strict';
const { getUsr, listUsrNames } = require('./users');

function describe(id) {
  const user = getUsr(id);
  return user ? `#${user.id} ${user.name}` : `#${id} unknown`;
}

function summary() {
  return listUsrNames().join(', ');
}

module.exports = { describe, summary };
