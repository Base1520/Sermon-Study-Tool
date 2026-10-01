import books from './bible-books.json' with { type: 'json' }
export function normalizeReference(value) {
  const reference = String(value || '').normalize('NFKC').replace(/[‐‑‒–—―−﹘﹣－]/g, '-').trim().replace(/\s+/g, ' ')
  return reference && reference.length <= 100 ? reference : null
}
const normalize = value => value.toLowerCase().replace(/\./g, '').replace(/^(first|1st)\s*/, '1').replace(/^(second|2nd)\s*/, '2').replace(/^(third|3rd)\s*/, '3').replace(/\s+/g, '').replace(/^iii(?=[a-z])/, '3').replace(/^ii(?=[a-z])/, '2').replace(/^i(?=[a-z])/, '1')
const names = new Map(books.flatMap(book => [book.name, ...book.aliases].map(name => [normalize(name), book.testament])))
names.set('revelations', 'NT'); names.set('mrk', 'NT')
// Parse the whole string. Never let an arbitrary tail after a chapter hide an
// OT or unknown book. Separators and chapter continuations inherit only a
// recognized preceding book; every explicit book must be NT.
export function isNewTestament(reference) {
  const input = normalizeReference(reference)
  if (!input) return false
  const parts = input.split(/\s*(?:[;,&]|\band\b)\s*|(?<=\d)\s+(?=(?:(?:[1-3]|I{1,3}|First|Second|Third|[1-3](?:st|nd|rd))\s*)?[a-z])/i)
  for (let i = 0; i < parts.length - 1; i++) {
    if (/^[1-3]$/.test(parts[i])) parts.splice(i, 2, parts[i] + ' ' + parts[i + 1])
  }
  let previous = false
  return parts.every(part => {
    const value = part.trim()
    if (previous && /^\d+(?::\d+)?(?:\s*-\s*\d+(?::\d+)?)?$/.test(value)) return true
    const match = value.match(/^((?:(?:[1-3](?:st|nd|rd)?|I{1,3}|First|Second|Third)\s*)?[a-z][a-z.\s]*?)(?:\s*\d+(?::\d+)?(?:\s*-\s*\d+(?::\d+)?)?)?$/i)
    previous = !!match && names.get(normalize(match[1])) === 'NT'
    return previous
  })
}
