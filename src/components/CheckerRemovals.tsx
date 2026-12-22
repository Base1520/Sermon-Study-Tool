import { useState } from 'react'
import { BASE } from '../theme'
import { summarizeCheck } from '../lib/removals'

const serif = { fontFamily: 'Crimson Pro, serif', fontSize: 16, lineHeight: 1.65 } as const

/**
 * One quiet line that opens to the claims the checker took out, and why.
 * Closed by default: the reading comes first, and this is here to be inspected.
 */
export function CheckerRemovals({ verification }: { verification: unknown }) {
  const [open, setOpen] = useState(false)
  const check = summarizeCheck(verification)
  if (check.state === 'none') return null

  const note = { ...serif, color: BASE.khaki, marginBottom: 32 }
  if (check.state === 'pending') {
    return <div style={note} role="status">The checker is still going through the factual claims above.</div>
  }
  const n = check.removals.length
  const unfinished = check.state === 'incomplete'
    ? 'The checker did not finish, so some factual claims in this reading were not checked.'
    : null
  if (!n && unfinished) return <div style={note}>{unfinished}</div>
  if (!n) {
    return (
      <div style={note}>
        The checker looked at {check.looked} {check.looked === 1 ? 'sentence' : 'sentences'} and removed none. It can still miss things.
      </div>
    )
  }
  return (
    <section style={{ marginBottom: 40 }}>
      {unfinished && <div style={{ ...note, marginBottom: 6 }}>{unfinished}</div>}
      <button
        type="button"
        aria-expanded={open}
        aria-controls="checker-removals"
        onClick={() => setOpen(o => !o)}
        style={{
          ...serif, color: BASE.gold, background: 'none', border: 'none', padding: '6px 0',
          cursor: 'pointer', textAlign: 'left', textDecoration: 'underline', textUnderlineOffset: 4,
        }}
      >
        {n} {n === 1 ? 'claim' : 'claims'} removed. {open ? 'Hide' : 'See why'}
      </button>
      {open && (
        <div id="checker-removals" style={{ marginTop: 10 }}>
          <p style={{ ...serif, color: BASE.boneMid, margin: '0 0 16px' }}>
            After the reading was written, a second pass tried to prove its factual claims wrong. These did not hold up.
            The checker can be wrong too, so weigh its reasons.
          </p>
          {check.removals.map((r, i) => (
            <div key={i} style={{ padding: '14px 0', borderTop: `1px solid ${BASE.border}` }}>
              <div style={{ fontFamily: 'Saira, sans-serif', fontSize: 13, color: BASE.khaki }}>{r.where}</div>
              <div style={{ ...serif, color: BASE.boneMid, margin: '4px 0' }}>“{r.claim}”</div>
              <div style={{ ...serif, color: BASE.bone }}>
                {r.outcome} {r.reason ? `Why: ${r.reason}` : 'The checker’s wording failed a language screen, so its reason is not shown.'}
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  )
}
