// Shared wire projection: retain only data the hosted prompts actually consume.
// Keep truncation identical on both sides. The server validates the raw envelope
// (including its byte cap and whitelist) before applying this projection.
// WATCHDOG_MAX_CHARS bounds the automatic check, which the renderer windows to
// the latest edit. WATCHDOG_FULL_MAX_CHARS bounds a manuscript sent whole.
const { WATCHDOG_MAX_CHARS, WATCHDOG_FULL_MAX_CHARS } = require('./watchdog-input.json')
const pick = (value, keys) => Object.fromEntries(keys.filter(k => value?.[k] !== undefined).map(k => [k, value[k]]))
const map = (value, fn) => Array.isArray(value) ? value.map(fn) : []
const outline = rows => map(rows, o => ({ ...pick(o, ['point', 'label']), sub: map(o.sub, s => pick(s, ['point', 'label'])) }))
// Validate before projection: strings must never be spread into numeric keys.
function validateInputShape(value, key = '', depth = 0) {
  const fail = () => { throw Object.assign(new Error('Invalid or oversized tool input.'), { code: 'INPUT_TOO_LARGE' }) }
  if (depth > 12) fail()
  if (key === 'reference' && value != null && typeof value !== 'string') fail()
  if (typeof value === 'string') { if (key === 'reference' && value.length > 200) fail(); return }
  if (value == null || typeof value === 'boolean' || typeof value === 'number') return
  if (Array.isArray(value)) {
    if (value.length > 60) fail()
    const objectRows = ['phrases', 'outline', 'sub', 'culturalNotes', 'passages', 'sermons', 'history'].includes(key)
    for (const row of value) {
      if (objectRows && (!row || typeof row !== 'object' || Array.isArray(row))) fail()
      validateInputShape(row, '', depth + 1)
    }
    return
  }
  if (typeof value !== 'object') fail()
  for (const [name, child] of Object.entries(value)) {
    if (['analysis', 'passageContext', 'profile', 'series', 'authorIntent'].includes(name) && child != null && (typeof child !== 'object' || Array.isArray(child))) fail()
    if (['phrases', 'outline', 'sub', 'culturalNotes', 'passages', 'sermons', 'biblicalThemes', 'history'].includes(name) && child != null && !Array.isArray(child)) fail()
    validateInputShape(child, name, depth + 1)
  }
}
function validateAnalysis(analysis) {
  if (!analysis || typeof analysis !== 'object' || Array.isArray(analysis)) throw Object.assign(new Error('Analysis must be an object.'), { code: 'INPUT_TOO_LARGE' })
  validateInputShape({ analysis })
  if (Buffer.byteLength(JSON.stringify(analysis)) > 60000) throw Object.assign(new Error('Analysis is too large.'), { code: 'INPUT_TOO_LARGE' })
}
function projectToolInput(tool, input) {
  validateInputShape(input)
  const a = input.analysis
  switch (tool) {
    case 'word-study': return pick(input, ['word', 'clauseText', 'reference'])
    case 'fetch-commentary': return pick(input, ['reference', 'passageText', 'mainTheme'])
    case 'get-cross-refs': return pick(input, ['reference', 'mainTheme', 'biblicalThemes'])
    case 'eisegesis-check': return {
      manuscriptText: input.manuscriptText?.slice(0, WATCHDOG_FULL_MAX_CHARS),
      passageContext: { ...pick(input.passageContext, ['reference', 'mainTheme']), phrases: map(input.passageContext?.phrases?.slice(0, 8), p => ({ type: p.type, text: p.text?.slice(0, 80) })) },
    }
    case 'draft-sermon': {
      const book = a?.reference?.replace(/\s+\d.*/, '').trim() ?? ''
      return {
        analysis: { ...pick(a, ['reference', 'mainTheme']), phrases: map(a?.phrases, p => pick(p, ['type', 'text', 'theologicalNote'])), outline: outline(a?.outline), culturalNotes: map(a?.culturalNotes, n => pick(n, ['term', 'explanation'])) },
        profile: input.profile ? { ...pick(input.profile, ['identity', 'theology', 'hermeneutics', 'preachingMethod', 'congregation']), learnedInsights: input.profile.learnedInsights?.slice(0, 5), sermons: map(input.profile.sermons?.filter(s => s.title.toLowerCase().includes(book.toLowerCase())).slice(0, 2), s => ({ title: s.title, text: s.text.slice(0, 2000) })) } : null,
      }
    }
    case 'mission-brief': return { analysis: { ...pick(a, ['reference', 'mainTheme']), authorIntent: a?.authorIntent ? pick(a.authorIntent, ['doing', 'inOrderThat']) : undefined, outline: map(a?.outline, o => pick(o, ['point', 'label'])) }, draft: input.draft == null ? input.draft : String(input.draft).slice(0, 3000) }
    case 'series-synthesize': return { series: { name: input.series?.name, passages: map(input.series?.passages, p => ({ ...pick(p, ['reference', 'mainTheme', 'biblicalThemes']), outline: map(p.outline, o => pick(o, ['point', 'label'])) })) } }
    case 'group-guide-generate': case 'group-guide-save': {
      const result = {
        analysis: { ...pick(a, ['reference', 'passageText', 'translation', 'genre']), phrases: map(a?.phrases, p => pick(p, ['text', 'type', 'connective'])) },
        plainDoc: input.plainDoc?.verification?.status === 'ok' ? { ...pick(input.plainDoc, ['meaning', 'outline', 'restraint', 'differ', 'unknowns']), verification: { status: 'ok' } } : null,
      }
      if (tool === 'group-guide-save') {
        // The verifier already normalizes and clips each editable field using
        // these exact budgets; never send cached verification/source metadata.
        result.guide = require('../groupguide').validateGroupGuide(input.guide, { reference: a?.reference })
      }
      return result
    }
    default: throw new Error('Unknown hosted tool')
  }
}
module.exports = { projectToolInput, validateInputShape, validateAnalysis, WATCHDOG_MAX_CHARS, WATCHDOG_FULL_MAX_CHARS }
