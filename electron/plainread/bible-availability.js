const { isNewTestament } = require('./bible-reference.mjs')
function translationUnavailable(reference, translation) {
  return translation === 'ylt' && !isNewTestament(reference)
}
module.exports = { translationUnavailable }
