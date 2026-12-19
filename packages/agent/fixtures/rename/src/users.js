'use strict';

const USERS = [
  { id: 1, name: 'Ada' },
  { id: 2, name: 'Grace' },
];

function getUsr(id) {
  return USERS.find((u) => u.id === id);
}

function listUsrNames() {
  return USERS.map((u) => u.name);
}

module.exports = { getUsr, listUsrNames };
