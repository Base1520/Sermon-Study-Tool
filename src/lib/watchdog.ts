import { WATCHDOG_MAX_CHARS, WATCHDOG_FULL_MAX_CHARS } from '../../electron/plainread/watchdog-input.json'
// Cache only successful checks; failed checks remain retryable. Include passage
// context so switching studies never reuses a result for a different passage.
export function createWatchdogCache() {
  let completed: string | null = null
  const pending = new Set<string>()
  return {
    async begin(text: string, context: unknown) {
      const bytes = new TextEncoder().encode(JSON.stringify({
        // Same bound the shared wire projection applies on both sides.
        manuscriptText: text.slice(0, WATCHDOG_FULL_MAX_CHARS),
        passageContext: {
          reference: (context as any)?.reference,
          mainTheme: (context as any)?.mainTheme,
          phrases: ((context as any)?.phrases ?? []).slice(0, 8).map((p: any) => ({ type: p.type, text: p.text?.slice(0, 80) })),
        },
      }))
      const digest = await crypto.subtle.digest('SHA-256', bytes)
      const hash = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
      if (completed === hash) return { hash, state: 'completed' as const }
      if (pending.has(hash)) return { hash, state: 'pending' as const }
      pending.add(hash)
      return { hash, state: 'new' as const }
    },
    finish(hash: string, success: boolean) {
      pending.delete(hash)
      if (success) completed = hash
    },
  }
}

export interface WatchdogFlag { quotedText?: string; type?: string; issue?: string; unplaced?: boolean }
export interface WatchdogCoverage { checked: number; total: number }

/** What one check sends. The button sends the manuscript; typing sends a window around the edit. */
export function checkInput(text: string, manual: boolean, editedAt = 0): string {
  if (manual) return text.slice(0, WATCHDOG_FULL_MAX_CHARS)
  if (text.length <= WATCHDOG_MAX_CHARS) return text
  const start = Math.max(0, Math.min(editedAt - WATCHDOG_MAX_CHARS / 4, text.length - WATCHDOG_MAX_CHARS))
  return text.slice(start, start + WATCHDOG_MAX_CHARS)
}

/** Where two versions of a manuscript first differ. */
export function firstDifference(before: string, after: string): number {
  const end = Math.min(before.length, after.length)
  let i = 0
  while (i < end && before[i] === after[i]) i++
  return i
}

/**
 * How much was really read. A server that does not report it is one that still
 * stops at the old limit, so never credit it with more than that.
 */
export function coverageOf(sent: string, total: number, checkedChars: unknown): WatchdogCoverage {
  const read = typeof checkedChars === 'number' && Number.isFinite(checkedChars) ? checkedChars : WATCHDOG_MAX_CHARS
  return { checked: Math.max(0, Math.min(read, sent.length)), total }
}

const plain = (s: string) => s.toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-').replace(/\s+/g, ' ').trim()
export function quoteIn(text: string, quote?: string): boolean {
  const q = plain(quote ?? '')
  return q.length > 0 && plain(text).includes(q)
}

/**
 * A flag whose quote cannot be found is kept and marked, never dropped: a
 * finding that vanishes over a misquoted word would look like a clean check.
 * A partial check replaces only the findings inside the part it read.
 */
export function mergeFlags(prior: WatchdogFlag[], next: WatchdogFlag[], sent: string, text: string): WatchdogFlag[] {
  const fresh = next.map(f => ({ ...f, unplaced: !quoteIn(text, f.quotedText) }))
  if (sent.length >= text.length) return fresh
  return [...prior.filter(f => f.unplaced || (quoteIn(text, f.quotedText) && !quoteIn(sent, f.quotedText))), ...fresh]
}
