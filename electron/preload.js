const { contextBridge, ipcRenderer } = require('electron')

// Fan tool offers into the same account surface used by Analyze, including
// tools nested several components below App. Keep the IPC tag intact.
const toolOfferListeners = new Set()
async function invokeTool(name, payload) {
  try { return await ipcRenderer.invoke(name, payload) }
  catch (error) {
    const message = String(error?.message || error)
    const at = message.indexOf('__OPERATOR_OFFER__')
    if (at >= 0) {
      try {
        const offer = JSON.parse(message.slice(at + '__OPERATOR_OFFER__'.length))
        if (offer.status === 402 || offer.error === 'UPGRADE_REQUIRED') {
          for (const listener of toolOfferListeners) listener(message)
        }
      } catch { /* Ordinary errors keep the normal tool error path. */ }
    }
    throw error
  }
}

// Session-wide automatic watchdog backoff; account refresh only resets it when
// entitlement actually changes (ordinary usage-count refreshes do not).
let watchdogBlocked = false
let watchdogFailures = 0
let watchdogActive = null
let watchdogNewest = null
let watchdogHosted = null
let watchdogAnonymous = null
let watchdogRateLimit = null
let watchdogEntitlement
async function refreshHostedMe() {
  const me = await ipcRenderer.invoke('hosted-me')
  // null means either local-key mode or a temporarily unreachable hosted
  // server. It is never evidence that a paying man became anonymous.
  if (!me) return me
  watchdogHosted = true
  watchdogAnonymous = !me.accountId
  const signature = JSON.stringify([me.accountId, me.plan, me.paying, me.status, me.allowance])
  if (watchdogEntitlement !== undefined && signature !== watchdogEntitlement) {
    watchdogBlocked = false
    watchdogRateLimit = null
  }
  watchdogEntitlement = signature
  return me
}
async function automaticWatchdogAllowed() {
  if (watchdogHosted === null) {
    try { watchdogHosted = Boolean(await ipcRenderer.invoke('hosted-enabled')) }
    catch { return false }
  }
  // Local-key builds have no hosted account and must keep their local watchdog.
  if (!watchdogHosted) return true
  if (watchdogAnonymous === null) {
    try { if (!await refreshHostedMe()) return false } catch { return false }
  }
  return !watchdogAnonymous
}
function flagManuscript(payload = {}) {
  if (payload.manual) return runWatchdog(payload)
  const hash = payload.contentHash || JSON.stringify([payload.manuscriptText, payload.passageContext])
  const notifyOnly = Boolean(payload.notifyOnly)
  const cacheState = payload.watchdogCacheState
  // A completed renderer-cache hit is authoritative: it may cancel queued
  // obsolete work, but it must never create a second model request.
  if (notifyOnly && cacheState === 'completed') {
    watchdogNewest?.resolve({ flags: [], error: 'WATCHDOG_SUPERSEDED' })
    watchdogNewest = null
    return Promise.resolve({ flags: [], error: 'WATCHDOG_CACHED' })
  }
  if (watchdogActive) {
    if (watchdogActive.hash === hash) {
      watchdogNewest?.resolve({ flags: [], error: 'WATCHDOG_SUPERSEDED' })
      watchdogNewest = null
      return watchdogActive.promise
    }
    if (watchdogNewest?.hash === hash) return watchdogNewest.promise
    watchdogNewest?.resolve({ flags: [], error: 'WATCHDOG_SUPERSEDED' })
    watchdogNewest = null
    // A pending cache hit can attach only to the matching active/queued work.
    // If neither exists, fail neutral instead of starting an unowned request.
    if (notifyOnly) return Promise.resolve({ flags: [], error: 'WATCHDOG_SUPERSEDED' })
    let resolve
    const promise = new Promise(done => { resolve = done })
    watchdogNewest = { hash, payload, promise, resolve }
    return promise
  }
  if (notifyOnly) return Promise.resolve({ flags: [], error: cacheState === 'completed' ? 'WATCHDOG_CACHED' : 'WATCHDOG_SUPERSEDED' })
  const promise = runWatchdog(payload).finally(() => {
    watchdogActive = null
    const newest = watchdogNewest
    watchdogNewest = null
    if (newest) flagManuscript(newest.payload).then(newest.resolve)
  })
  watchdogActive = { hash, promise }
  return promise
}
async function runWatchdog({ manual = false, notifyOnly: _notifyOnly, watchdogCacheState: _watchdogCacheState, ...payload } = {}) {
  if (!manual) {
    if (!await automaticWatchdogAllowed() || watchdogBlocked) return { flags: [], error: 'WATCHDOG_OFF' }
    if (watchdogRateLimit) {
      if (Date.now() < watchdogRateLimit.until) return { flags: [], error: 'WATCHDOG_OFF' }
      // The reset/backoff deadline passed; unchanged content may retry too.
      watchdogRateLimit = null
    }
  }
  try {
    const result = await (manual ? invokeTool('eisegesis-check', payload) : ipcRenderer.invoke('eisegesis-check', payload))
    watchdogFailures = 0
    return result
  } catch (error) {
    const message = String(error?.message || error)
    const at = message.indexOf('__OPERATOR_OFFER__')
    if (at >= 0) {
      try {
        const offer = JSON.parse(message.slice(at + '__OPERATOR_OFFER__'.length))

        if (offer.status === 401 && watchdogAnonymous) watchdogRateLimit = { until: Date.now() + 60 * 60 * 1000 }
        if (['TOOL_DAILY_LIMIT', 'ACCOUNT_DAILY_SPEND_LIMIT'].includes(offer.error || offer.code)) {
          const reset = offer.resetAt ?? offer.resetTime ?? offer.resetsAt
          const until = typeof reset === 'number' ? (reset < 1e12 ? reset * 1000 : reset) : Date.parse(reset)
          watchdogRateLimit = { until: Number.isFinite(until) && until > Date.now() ? until : Date.now() + 60 * 60 * 1000 }
        } else if (offer.status === 429) {
          watchdogRateLimit = { until: Date.now() + Math.min(300_000, 15_000 * 2 ** watchdogFailures++) }
        }
      } catch { /* Keep ordinary errors retryable. */ }
    }
    // Exhausted transport/gateway retries must not restart at the next idle.
    if (at < 0 || /"status":5\d\d/.test(message)) {
      watchdogRateLimit = { until: Date.now() + Math.min(300_000, 15_000 * 2 ** watchdogFailures++) }
    }
    if (manual) throw error
    return { flags: [], error: 'WATCHDOG_OFF' }
  }
}

contextBridge.exposeInMainWorld('electronAPI', {
  analyzePassage: (payload) => ipcRenderer.invoke('analyze-passage', payload),
  plainRead: (args) => ipcRenderer.invoke('plain-read', args),
  plainAsk: (args) => ipcRenderer.invoke('plain-ask', args),
  groupGuideLoad: (args) => ipcRenderer.invoke('group-guide-load', args),
  groupGuideGenerate: (args) => invokeTool('group-guide-generate', args),
  groupGuideSave: (args) => invokeTool('group-guide-save', args),
  groupGuideExportPdf: (args) => ipcRenderer.invoke('group-guide-export-pdf', args),
  historyList: () => ipcRenderer.invoke('history-list'),
  historyDelete: (id) => ipcRenderer.invoke('history-delete', id),
  historySaveAnnotations: (id, annotations) => ipcRenderer.invoke('history-save-annotations', { id, annotations }),
  getCrossRefs: (payload) => invokeTool('get-cross-refs', payload),
  wordStudy: (payload) => invokeTool('word-study', payload),
  exportPdf: (payload) => ipcRenderer.invoke('export-pdf', payload),
  scholarChatContext: (payload) => ipcRenderer.invoke('scholar-chat-context', payload),
  scholarChat: (payload) => ipcRenderer.invoke('scholar-chat', payload),
  fetchBible: async (payload) => {
    let result
    try { result = await ipcRenderer.invoke('fetch-bible', payload) }
    catch { throw new Error('Could not load this Bible passage. Check your connection and try again.') }
    if (result?.error) throw Object.assign(new Error(result.message), { code: result.error })
    return result
  },
  profileGet: () => ipcRenderer.invoke('profile-get'),
  profileSave: (profile) => ipcRenderer.invoke('profile-save', profile),
  profileAddSermon: (payload) => ipcRenderer.invoke('profile-add-sermon', payload),
  profileSearchSermons: (query) => ipcRenderer.invoke('profile-search-sermons', query),
  profileGetSermon: (id) => ipcRenderer.invoke('profile-get-sermon', id),
  draftSermon: (payload) => invokeTool('draft-sermon', payload),
  agentChat: (payload) => ipcRenderer.invoke('agent-chat', payload),
  flagManuscript,
  sessionUpdateDraft: (id, draft) => ipcRenderer.invoke('session-update-draft', { id, draft }),
  sessionUpdateChat: (id, scholarMessages) => ipcRenderer.invoke('session-update-chat', { id, scholarMessages }),
  sessionLoadLatest: () => ipcRenderer.invoke('session-load-latest'),
  fetchCommentary: (payload) => invokeTool('fetch-commentary', payload),
  seriesList: () => ipcRenderer.invoke('series-list'),
  seriesCreate: (payload) => ipcRenderer.invoke('series-create', payload),
  seriesAddPassage: (payload) => ipcRenderer.invoke('series-add-passage', payload),
  seriesRemovePassage: (payload) => ipcRenderer.invoke('series-remove-passage', payload),
  seriesDelete: (id) => ipcRenderer.invoke('series-delete', id),
  seriesSynthesize: (payload) => invokeTool('series-synthesize', payload),
  scanAssetImages: () => ipcRenderer.invoke('scan-asset-images'),
  openHelpVideo: (url) => ipcRenderer.invoke('open-help-video', url),
  openExternal: (url) => ipcRenderer.invoke('open-external', url),
  openEnquiry: (payload) => ipcRenderer.invoke('open-enquiry', payload),
  getAppVersion: () => ipcRenderer.invoke('get-app-version'),
  testAnthropicKey: (apiKey) => ipcRenderer.invoke('test-anthropic-key', apiKey),
  secretStatus: () => ipcRenderer.invoke('secret-status'),

  // Licensing. The renderer reads status to decide what to SHOW; it never
  // decides what may RUN — every paid capability is gated in main.
  licenseStatus: () => ipcRenderer.invoke('license-status'),

  // ── Hosted account ────────────────────────────────────────────────────────
  // Present on every build; hostedEnabled() is false on a local-key build and
  // the renderer hides the whole surface.
  onHostedToolOffer: (listener) => {
    toolOfferListeners.add(listener)
    return () => toolOfferListeners.delete(listener)
  },
  hostedEnabled: () => ipcRenderer.invoke('hosted-enabled'),
  hostedMe: refreshHostedMe,
  hostedRedeem: (code) => ipcRenderer.invoke('hosted-redeem', code),
  hostedCheckout: (payload) => ipcRenderer.invoke('hosted-checkout', payload),
  hostedTopup: () => ipcRenderer.invoke('hosted-topup'),
  hostedPortal: () => ipcRenderer.invoke('hosted-portal'),
  feedbackSubmit: (payload) => ipcRenderer.invoke('feedback-submit', payload),
  feedbackList: (limit) => ipcRenderer.invoke('feedback-list', limit),
  hostedClaim: () => ipcRenderer.invoke('hosted-claim'),
  hostedDeviceLink: () => ipcRenderer.invoke('hosted-device-link'),
  hostedDevices: () => ipcRenderer.invoke('hosted-devices'),
  hostedDeviceRevoke: (deviceId) => ipcRenderer.invoke('hosted-device-revoke', deviceId),
  licenseSet: (licenseString) => ipcRenderer.invoke('license-set', licenseString),
  licenseCatalog: () => ipcRenderer.invoke('license-catalog'),
  saveApiKeys: (keys) => ipcRenderer.invoke('save-api-keys', keys),
  migrateLegacyApiKeys: (keys) => ipcRenderer.invoke('migrate-legacy-api-keys', keys),
  setUiZoom: (f) => ipcRenderer.invoke('set-ui-zoom', f),
  getUiZoom: () => ipcRenderer.invoke('get-ui-zoom'),
  missionBrief: (payload) => invokeTool('mission-brief', payload),
  pickMediaFile: () => ipcRenderer.invoke('pick-media-file'),
  reviewDelivery: (payload) => ipcRenderer.invoke('review-delivery', payload),
  calendarGet: () => ipcRenderer.invoke('calendar-get'),
  calendarSet: (date, entry) => ipcRenderer.invoke('calendar-set', { date, entry }),
  platform: process.platform,
  onOpenFeedback: (cb) => {
    const handler = () => cb()
    ipcRenderer.on('open-feedback', handler)
    return () => ipcRenderer.removeListener('open-feedback', handler)
  },
  onAnalysisProgress: (cb) => {
    const handler = (_, data) => cb(data)
    ipcRenderer.on('analysis-progress', handler)
    return () => ipcRenderer.removeListener('analysis-progress', handler)
  },
  onChatChunk: (cb) => {
    const handler = (_, data) => cb(data)
    ipcRenderer.on('chat-chunk', handler)
    return () => ipcRenderer.removeListener('chat-chunk', handler)
  },
  /**
   * The claim check landing AFTER plainRead() already resolved.
   *
   * cb receives { requestId, requestedReference, reference, readingLevel, doc }.
   * Fires at most once per plain-read call, and only for a document that came
   * back with verification.status === 'pending'. `doc` is the whole corrected
   * document — swap it in, do not merge it.
   *
   * MATCH BEFORE YOU SWAP: two passages in quick succession produce two checks,
   * and the first can land second. Compare requestId (if you sent one) or
   * reference + readingLevel against what is on screen, and drop anything that
   * does not match. Returns an unsubscribe function; call it on unmount or the
   * handler outlives the component and swaps a document into a dead view.
   */
  onPlainReadVerified: (cb) => {
    const handler = (_, data) => cb(data)
    ipcRenderer.on('plain-read-verified', handler)
    return () => ipcRenderer.removeListener('plain-read-verified', handler)
  },
  /**
   * A SECTION of the document, the moment the model finishes writing it.
   *
   * cb receives { requestId, requestedReference, key, value }, once per
   * top-level field of the reading. The document is not shorter and the model
   * is not weaker — this removes the WAITING. The reader starts on the first
   * section while the last one is still being composed.
   *
   * DO NOT ASSUME AN ORDER and do not wait for a key you expect. Render what
   * arrives, as it arrives.
   *
   * PROVISIONAL. These sections have not been validated. validatePlainRead runs
   * over the complete document after the stream closes; when plainRead()
   * resolves, swap the whole returned document in and stop trusting the pieces.
   *
   * key === '__reset__' means DISCARD EVERYTHING RENDERED SO FAR and return to
   * the loading state — an attempt was abandoned and the retry is writing a
   * different document.
   *
   * MATCH BEFORE YOU RENDER: compare requestId against the request in flight
   * and drop anything stale. Returns an unsubscribe function; call it on
   * unmount or the handler outlives the component and paints into a dead view.
   */
  onPlainReadSection: (cb) => {
    const handler = (_, data) => cb(data)
    ipcRenderer.on('plain-read-section', handler)
    return () => ipcRenderer.removeListener('plain-read-section', handler)
  },
})
