'use strict';

function capitalize(word) {
  if (word === '') return '';
  return word[0].toUpperCase() + word.slice(1);
}

function titleCase(text) {
  return text.split(' ').map(capitalize).join(' ');
}

module.exports = { capitalize, titleCase };
