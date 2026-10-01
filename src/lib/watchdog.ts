import { WATCHDOG_MAX_CHARS } from '../../electron/plainread/watchdog-input.json'
// Cache only successful checks; failed checks remain retryable. Include passage
// context so switching studies never reuses a result for a different passage.
export function createWatchdogCache() {
  let completed: string | null = null
  const pending = new Set<string>()
  return {
    async begin(text: string, context: unknown) {
      const bytes = new TextEncoder().encode(JSON.stringify({
        // The watchdog never checks beyond the server's first 4,000 characters.
        manuscriptText: text.slice(0, WATCHDOG_MAX_CHARS),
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
