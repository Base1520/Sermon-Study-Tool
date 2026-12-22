/**
 * What the claim checker took out of a reading, in the reader's words.
 *
 * verify.js records every verdict on doc.verification.notes. Only REFUTED
 * claims that changed the page belong here. Claims it could not settle are
 * already listed under "What I couldn't answer", so they are not repeated.
 */
export interface Removal { where: string; claim: string; reason: string | null; outcome: string }
export type CheckSummary =
  | { state: 'none' }
  | { state: 'pending' }
  | { state: 'done' | 'incomplete'; looked: number; removals: Removal[] }

const WHERE: Record<string, string> = {
  genre: 'What kind of writing this is',
  setting: 'Who wrote it, and to whom',
  surroundings: 'What sits on either side of it',
  words: 'The words, and how the sentence works',
  story: 'Where this sits in the whole story',
  doing: 'What the author is doing with it',
  'situation.when': 'When it was written',
  'situation.where': 'Where it was written',
  'situation.pressure': 'What the first readers were facing',
}
const OUTCOME: Record<string, string> = {
  removed: 'Removed.',
  replaced: 'That part was rewritten without it.',
  blanked: 'Removed. Too little was left in that part to keep.',
}
/** verify.js writes this in place of a reason whose wording it screened out. */
const WITHHELD = /^the wording of this finding was withheld/i

export function summarizeCheck(verification: unknown): CheckSummary {
  const v = verification as { status?: string; checked?: number; notes?: unknown } | null | undefined
  if (v?.status === 'pending') return { state: 'pending' }
  // 'skipped' means there was nothing to check. 'failed' can be a check that
  // stopped partway: it may still have removed claims, and the reader must be
  // told the rest went unchecked. Nothing else on the page says so.
  if (v?.status !== 'ok' && v?.status !== 'failed') return { state: 'none' }
  const notes = Array.isArray(v.notes) ? v.notes : []
  const removals: Removal[] = []
  for (const n of notes) {
    if (n?.verdict !== 'REFUTED' || !OUTCOME[n.action] || typeof n.claim !== 'string' || !n.claim.trim()) continue
    const reason = typeof n.reason === 'string' && n.reason.trim() && !WITHHELD.test(n.reason) ? n.reason.trim() : null
    removals.push({ where: WHERE[n.step] ?? 'Elsewhere in the reading', claim: n.claim.trim(), reason, outcome: OUTCOME[n.action] })
  }
  const looked = Number.isFinite(v.checked) ? Number(v.checked) : 0
  if (v.status === 'failed') return { state: 'incomplete', looked, removals }
  if (!looked && !removals.length) return { state: 'none' }
  return { state: 'done', looked, removals }
}
