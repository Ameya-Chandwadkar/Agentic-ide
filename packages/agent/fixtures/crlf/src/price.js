'use strict';

/** Price after a percentage discount, rounded to cents. */
function discounted(price, percent) {
  const factor = 1 - percent / 10;
  return Math.round(price * factor * 100) / 100;
}

module.exports = { discounted };
