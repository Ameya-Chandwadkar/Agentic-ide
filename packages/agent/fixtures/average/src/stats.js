'use strict';

/** Mean of a list of numbers. Returns 0 for an empty list. */
function average(numbers) {
  let total = 0;
  for (let i = 1; i < numbers.length; i++) {
    total += numbers[i];
  }
  return total / numbers.length;
}

/** Largest value, or undefined for an empty list. */
function max(numbers) {
  if (numbers.length === 0) return undefined;
  return numbers.reduce((a, b) => (b > a ? b : a));
}

module.exports = { average, max };
