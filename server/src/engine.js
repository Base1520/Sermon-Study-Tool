/**
 * engine.js — the server's adapter onto the reading engine.
 *
 * The engine itself is untouched: electron/plainread/* imports nothing from
 * Electron and takes every dependency by injection. This file supplies the
 * server's versions of those dependencies — a Postgres-backed cache instead of
 * electron-store, the server's key instead of the user's, a usage recorder that
 * writes to a table instead of a file.
 *
 * Nothing here reimplements the engine. If a reading differs between the
 * desktop app and the server, that is a bug in this file.
 */

const path = require('path')
const Anthropic = require('@anthropic-ai/sdk')
const { budgetClientFactory } = require('./model-budget')

const ENGINE = path.join(__dirname, '../../electron/plainread')
const { plainRead, cacheKeyFor } = require(path.join(ENGINE, 'pipeline'))
const { withRetry, parseModelJSON, checkGenerationInput } = require(path.join(ENGINE, 'runtime'))
const { priceCall } = require(path.join(ENGINE, 'usage'))
const { analyzePassage, analysisCacheKey, forGeneration } = require(path.join(ENGINE, 'analyze'))
const { askAboutPassage } = require(path.join(ENGINE, 'ask'))
const { lookupPassage } = require(path.join(ENGINE, 'vault'))
const {
  generateQuickStudy,
  quickStudyCacheKey,
  analysisForQuickStudy,
  validateQuickStudy,
} = require('./quick-study')
const {
  generateGuidedStudy,
  guidedStudyGroundingNotes,
  guidedStudyCacheKey,
  analysisForGuidedStudy,
  validateGuidedStudy,
} = require('./guided-study')
const { answerSermonAgent } = require('./sermon-assist')

// One Railway process serves production today. Coalesce identical cold misses
// in-process so ten men opening the same text do not buy ten copies before the
// shared cache exists. A future multi-instance rollout needs a distributed
// lease, but should not hold a Postgres connection open during the model call.
const quickStudyInFlight = new Map()
const guidedStudyInFlight = new Map()

function withHostedRetry(operation, baseDelayMs = 2000) {
  return withRetry(operation, 2, baseDelayMs)
}

/**
 * A cache backed by Postgres, shaped like the one the engine expects.
 *
 * SHARED ACROSS EVERY ACCOUNT, ON PURPOSE. The engine's cache key is content-
 * addressed — it contains no user identity — so the second man to study Romans 8
 * gets the first man's document at zero marginal cost. That is the single
 * biggest margin lever in the hosted model and it costs nothing to take.
 *
 * get() is synchronous in the engine's contract, so the row is loaded before
 * the call and handed in as a plain object.
 */
function makeCache(preloaded, onWrite) {
  return {
    get: (key) => preloaded.get(key) ?? null,
    set: (key, value) => { preloaded.set(key, value); onWrite?.(key, value) },
  }
}

/** Load any cached documents this request might hit, in one round trip. */
async function preloadCache(db, keys) {
  const map = new Map()
  if (!keys.length) return map
  const { rows } = await db.query(
    `SELECT cache_key, document FROM document_cache WHERE cache_key = ANY($1)`,
    [keys],
  )
  for (const r of rows) map.set(r.cache_key, r.document)
  return map
}

/** Persist a generated document so nobody ever pays for it twice. */
async function writeCache(db, key, document) {
  await db.query(
    `INSERT INTO document_cache (cache_key, document)
          VALUES ($1, $2)
     ON CONFLICT (cache_key) DO UPDATE SET document = $2, updated_at = now()`,
    [key, document],
  )
}

/**
 * Record one model call, priced from Anthropic's own returned token counts.
 *
 * This is what finally replaces an estimated cost-per-study with a measured
 * one. Every row carries the study id, so the analyze fan-out, the document,
 * its retries and the verify pass roll up into a single number per study.
 */
function makeRecorder(db, { accountId, studyId, reference, installId }, pending) {
  return (label, usage, model) => {
    if (!usage) return null
    const priced = priceCall(usage, model)
    pending.estimatedUsd = Number(pending.estimatedUsd || 0) + priced.costUsd
    // Never let accounting delay or break a study in progress — but DO keep the
    // promise. Settlement sums these rows the instant the engine returns, and a
    // fire-and-forget insert can lose that race: studyCost() reads zero, the
    // reservation is released, and real spend never reaches the ledger or the
    // global ceiling. Collected here and awaited before anyone asks for a total.
    const write = db.query(
      `INSERT INTO usage_event
         (account_id, study_id, label, model, input_tokens, output_tokens,
          cache_write_tokens, cache_read_tokens, usd, reference, install_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [accountId ?? null, studyId, label, model,
       priced.inputTokens, priced.outputTokens,
       priced.cacheWriteTokens, priced.cacheReadTokens,
       priced.costUsd, reference ?? null, installId ?? null],
    ).then(
      () => null,
      (error) => error,
    )
    pending?.push(write)
    return priced
  }
}

class UsageAccountingError extends Error {
  constructor(message, { estimatedUsd = 0, cause = null } = {}) {
    super(message, cause ? { cause } : undefined)
    this.name = 'UsageAccountingError'
    this.code = 'USAGE_ACCOUNTING_FAILED'
    this.estimatedUsd = Math.max(Number(estimatedUsd) || 0, 0)
  }
}

async function drainUsageWrites(pending) {
  const failures = (await Promise.all(pending)).filter(Boolean)
  if (failures.length) {
    throw new UsageAccountingError('Model usage could not be recorded safely.', {
      estimatedUsd: pending.estimatedUsd,
      cause: failures[0],
    })
  }
}

function isUsageAccountingError(error) {
  return error?.code === 'USAGE_ACCOUNTING_FAILED'
}

/** Total what a study actually cost, for settling its reservation. */
async function studyCost(db, studyId) {
  try {
    const { rows } = await db.query(
      `SELECT COALESCE(SUM(usd), 0) AS usd FROM usage_event WHERE study_id = $1`,
      [studyId],
    )
    return Number(rows[0].usd)
  } catch (error) {
    throw new UsageAccountingError('Model usage could not be totaled safely.', { cause: error })
  }
}

/**
 * Run a reading.
 *
 * `onSection` is passed straight through, so sections stream to the client as
 * they complete exactly as they do on the desktop — the reader starts reading
 * while the rest is still being written, rather than watching a spinner for a
 * hundred seconds.
 */
async function runPlainRead(db, { analysis: rawAnalysis, requestedReference, level, accountId, studyId, installId, onSection }) {
  checkGenerationInput({ reference: requestedReference })

  // Strip per-user keys BEFORE anything hashes this. historyId rides in from the
  // renderer and would make every cache key unique — see forGeneration().
  const analysis = forGeneration(rawAnalysis)

  const pending = []
  const record = makeRecorder(db, { accountId, studyId, reference: requestedReference, installId }, pending)
  const writes = []
  // THE MARGIN LEVER, and it was switched off. This used to preload an EMPTY
  // key list, so the shared document cache could never hit and every account
  // paid full generation cost for a passage already written. cacheKeyFor() is
  // the pipeline's own key function, so the key we look up is by construction
  // the key it will look for.
  const preloaded = await preloadCache(db, [cacheKeyFor(analysis, level)])
  const cache = makeCache(preloaded, (k, v) => writes.push(writeCache(db, k, v)))

  try {
    return await plainRead({
      analysis,
      requestedReference,
      ...(level ? { level } : {}),
      apiKey: process.env.ANTHROPIC_API_KEY,
      createClient: budgetClientFactory('read', apiKey => new Anthropic.default({ apiKey, maxRetries: 0 })),
      cache,
      retry: withHostedRetry,
      parse: parseModelJSON,
      onSection,
      onUsage: record,
    })
  } finally {
    await Promise.allSettled(writes)
    await drainUsageWrites(pending)
  }
}

/**
 * Run the analysis fan-out — the first half of a study.
 *
 * Cached in the same content-addressed table as documents and under the engine's
 * own key function, so the desktop and the server agree on what counts as the
 * same analysis. The second man to open Romans 8 pays nothing for this half
 * either.
 */
async function runAnalyze(db, { text, reference, accountId, studyId, installId, onStage }) {
  const key = analysisCacheKey(reference, text)

  const { rows } = await db.query(
    `SELECT document FROM document_cache WHERE cache_key = $1`, [key])
  if (rows.length) return { analysis: rows[0].document, cached: true }

  const pending = []
  const record = makeRecorder(db, { accountId, studyId, reference, installId }, pending)
  try {
    const analysis = await analyzePassage({
      text,
      reference,
      apiKey: process.env.ANTHROPIC_API_KEY,
      createClient: budgetClientFactory('analyze', apiKey => new Anthropic.default({ apiKey, maxRetries: 0 })),
      retry: withHostedRetry,
      parse: parseModelJSON,
      onStage,
      onUsage: record,
    })

    await writeCache(db, key, analysis)
    return { analysis, cached: false }
  } finally {
    await drainUsageWrites(pending)
  }
}

/**
 * Run the phone's one-call lookup.
 *
 * This is deliberately separate from runAnalyze + runPlainRead. The phone is
 * for answering a fast question about a passage, not for running the desktop's
 * full sermon-preparation pipeline behind a smaller screen.
 */
async function runQuickStudy(db, { text, reference, translation, accountId, studyId, installId }) {
  const key = quickStudyCacheKey({ text, reference, translation })
  const vault = lookupPassage(reference, { maxNotes: 10, maxBookNotes: 4 })
  const vaultNotes = vault?.notes || []
  const preloaded = await preloadCache(db, [key])
  const cached = preloaded.get(key)
  if (cached?.document) {
    try {
      const document = validateQuickStudy(cached.document, {
        reference,
        text,
        translation,
        vaultNotes,
      })
      const analysis = analysisForQuickStudy(document, text)
      return { document: { ...document, fromCache: true }, analysis, cached: true }
    } catch {
      // Old or insufficiently grounded cache entries are regenerated under
      // the current validator instead of surviving a safety correction.
    }
  }

  const running = quickStudyInFlight.get(key)
  if (running) {
    const result = await running
    return { ...result, document: { ...result.document, fromCache: true }, cached: true }
  }

  const generation = (async () => {
    const pending = []
    try {
      const record = makeRecorder(db, { accountId, studyId, reference, installId }, pending)
      const document = await generateQuickStudy({
        text,
        reference,
        translation,
        apiKey: process.env.ANTHROPIC_API_KEY,
        createClient: budgetClientFactory('quick-study', apiKey => new Anthropic.default({ apiKey, maxRetries: 0 })),
        retry: withHostedRetry,
        parse: parseModelJSON,
        onUsage: record,
      })
      const analysis = analysisForQuickStudy(document, text)
      await writeCache(db, key, { document, analysis })
      return { document, analysis, cached: false }
    } finally {
      // A response that fails validation still consumed model tokens. Drain
      // usage writes before the route totals and refunds anything.
      await drainUsageWrites(pending)
    }
  })()

  quickStudyInFlight.set(key, generation)
  try {
    return await generation
  } finally {
    if (quickStudyInFlight.get(key) === generation) quickStudyInFlight.delete(key)
  }
}

async function runGuidedStudy(db, { text, reference, translation, accountId, studyId, installId }) {
  const key = guidedStudyCacheKey({ text, reference, translation })
  const vaultNotes = guidedStudyGroundingNotes(reference)
  const preloaded = await preloadCache(db, [key])
  const cached = preloaded.get(key)
  if (cached?.document) {
    try {
      const document = validateGuidedStudy(cached.document, {
        reference,
        text,
        translation,
        vaultNotes,
      })
      const analysis = analysisForGuidedStudy(document, text)
      return { document: { ...document, fromCache: true }, analysis, cached: true }
    } catch {
      // Regenerate documents that predate the current grounding contract.
    }
  }

  const running = guidedStudyInFlight.get(key)
  if (running) {
    const result = await running
    return { ...result, document: { ...result.document, fromCache: true }, cached: true }
  }

  const generation = (async () => {
    const pending = []
    try {
      const record = makeRecorder(db, { accountId, studyId, reference, installId }, pending)
      const document = await generateGuidedStudy({
        text,
        reference,
        translation,
        apiKey: process.env.ANTHROPIC_API_KEY,
        createClient: budgetClientFactory('guided-study', apiKey => new Anthropic.default({ apiKey, maxRetries: 0 })),
        retry: withHostedRetry,
        parse: parseModelJSON,
        onUsage: record,
      })
      const analysis = analysisForGuidedStudy(document, text)
      await writeCache(db, key, { document, analysis })
      return { document, analysis, cached: false }
    } finally {
      await drainUsageWrites(pending)
    }
  })()

  guidedStudyInFlight.set(key, generation)
  try {
    return await generation
  } finally {
    if (guidedStudyInFlight.get(key) === generation) guidedStudyInFlight.delete(key)
  }
}

/**
 * Answer a question about a reading already delivered.
 *
 * NOT a study, and deliberately not billed as one. The paywall's own words are
 * "read it, ask about it, export it" — charging a whole study to ask a follow-up
 * would make that sentence a lie. It is one small call against a document the
 * reader already paid for.
 *
 * Its cost is still recorded, so it reaches the global ceiling like everything
 * else. What bounds it is askCountToday() at the route.
 */
async function runAsk(db, { doc, analysis, question, history, vaultNotes, accountId, installId }) {
  const pending = []
  const record = makeRecorder(db, {
    accountId, studyId: `ask-${Date.now().toString(36)}`,
    reference: analysis?.reference, installId,
  }, pending)
  try {
    return await askAboutPassage({
      doc, analysis, question, history, vaultNotes,
      apiKey: process.env.ANTHROPIC_API_KEY,
      createClient: budgetClientFactory('ask', apiKey => new Anthropic.default({ apiKey, maxRetries: 0 })),
      retry: withHostedRetry,
      parse: parseModelJSON,
      onUsage: record,
    })
  } finally {
    await drainUsageWrites(pending)
  }
}

async function runSermonAssist(db, { agent, doc, analysis, question, history, accountId, installId, general = false }) {
  const pending = []
  const record = makeRecorder(db, {
    accountId,
    studyId: `sermon-assist-${Date.now().toString(36)}`,
    reference: analysis?.reference || doc?.reference || null,
    installId,
  }, pending)
  try {
    return await answerSermonAgent({
      agent,
      doc,
      analysis,
      question,
      history,
      general,
      apiKey: process.env.ANTHROPIC_API_KEY,
      createClient: budgetClientFactory(general ? 'sermon-assist-general' : 'sermon-assist-grounded', apiKey => new Anthropic.default({ apiKey, maxRetries: 0 })),
      retry: withHostedRetry,
      onUsage: record,
    })
  } finally {
    await drainUsageWrites(pending)
  }
}

/** How many questions this caller has asked in the last day. The bound on asks. */
async function askCountToday(db, { accountId, installId }) {
  const col = accountId ? 'account_id' : 'install_id'
  const val = accountId || installId
  if (!val) return Number.MAX_SAFE_INTEGER
  const { rows } = await db.query(
    `SELECT COUNT(*)::int AS n FROM usage_event
      WHERE ${col} = $1 AND label LIKE 'ask%' AND at > now() - interval '24 hours'`,
    [val],
  )
  return rows[0].n
}

/**
 * Is this exact reading already written?
 *
 * Checked BEFORE anyone is charged. The route used to claim a study first and
 * only look in the cache deep inside generation, which meant a document that
 * costs nothing to serve was still billed — every time. It is the difference
 * between "re-opening a study is free" and a free user losing his one credit to
 * a document already sitting in the database.
 */
async function cachedDocument(db, analysis, level) {
  try {
    const key = cacheKeyFor(forGeneration(analysis), level)
    const { rows } = await db.query(
      `SELECT document FROM document_cache WHERE cache_key = $1`, [key])
    return rows[0]?.document ?? null
  } catch {
    // A cache lookup must never be the thing that fails a reading.
    return null
  }
}

/**
 * Write the claim, the moment it is charged for.
 *
 * MUST NOT depend on model usage. It used to: ownership was inferred from
 * usage_event, so a CACHE HIT — which spends nothing and writes no usage rows —
 * produced a study its owner could not prove. In the product's most common path
 * (someone studies a passage another user already ran) a free user spent their
 * one lifetime credit and was then refused the reading.
 */
async function openStudy(db, { studyId, accountId, installId, reference, requestHash = null }) {
  await db.query(
    `INSERT INTO study (id, account_id, install_id, reference, state, request_hash)
          VALUES ($1, $2, $3, $4, 'analyzed', $5)
     ON CONFLICT (id) DO NOTHING`,
    [studyId, accountId ?? null, installId ?? null, reference ?? null, requestHash],
  )
}

async function saveStudyAnalysis(db, { studyId, accountId, installId, analysis }) {
  const identity = accountId
    ? { clause: 'account_id = $2', param: accountId }
    : { clause: 'install_id = $2 AND account_id IS NULL', param: installId }
  if (!studyId || !identity.param || !analysis) return false
  const { rowCount } = await db.query(
    `UPDATE study SET analysis = $3, updated_at = now()
      WHERE id = $1 AND ${identity.clause}`,
    [studyId, identity.param, analysis],
  )
  return rowCount > 0
}

async function saveStudyDocument(db, { studyId, accountId, installId, analysis, document, level, passage = null }) {
  const identity = accountId
    ? { clause: 'account_id = $2', param: accountId }
    : { clause: 'install_id = $2 AND account_id IS NULL', param: installId }
  if (!studyId || !identity.param || !document) return false
  const { rowCount } = await db.query(
    `UPDATE study
        SET analysis = COALESCE($3, analysis), document = $4, level = $5,
            passage = COALESCE($6, passage),
            state = 'done', completed_at = COALESCE(completed_at, now()), updated_at = now()
      WHERE id = $1 AND ${identity.clause}`,
    [studyId, identity.param, analysis ?? null, document, level ?? null, passage],
  )
  return rowCount > 0
}

/**
 * Try to take this study's ONE document, atomically.
 *
 * Returns true only for the caller that wins. The old check was a SELECT
 * followed by a decision, so two simultaneous readings could both see "no
 * document yet" and both generate — one claim, two bills, both paid by Cole.
 * A conditional UPDATE makes the winner unambiguous.
 *
 * The identity clause is the ownership check too, so a study can only be
 * claimed by the account that bought it or, for a free study, by the install
 * that bought it. `account_id IS NULL` on the anonymous branch stops a leaked
 * study id being used to ride a paying customer's reservation.
 */
async function claimStudyForReading(db, { studyId, accountId, installId }) {
  if (!studyId) return false
  if (!accountId) {
    if (!installId) return false
    const { rows } = await db.query(
      `UPDATE study
          SET state = 'reading', updated_at = now()
        WHERE id = $1 AND install_id = $2 AND account_id IS NULL AND state = 'analyzed'
        RETURNING id`,
      [studyId, installId],
    )
    return rows.length > 0
  }

  const client = typeof db.connect === 'function' ? await db.connect() : db
  const ownsClient = client !== db
  try {
    if (ownsClient) await client.query('BEGIN')
    const available = await client.query(
      `SELECT id FROM account
        WHERE id = $1 AND deleting_at IS NULL
        FOR SHARE`,
      [accountId],
    )
    if (!available.rows.length) {
      if (ownsClient) await client.query('ROLLBACK')
      return false
    }
    const { rows } = await client.query(
      `UPDATE study
          SET state = 'reading', updated_at = now()
        WHERE id = $1 AND account_id = $2 AND state = 'analyzed'
        RETURNING id`,
      [studyId, accountId],
    )
    if (ownsClient) await client.query('COMMIT')
    return rows.length > 0
  } catch (error) {
    if (ownsClient) await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    if (ownsClient) client.release()
  }
}

async function resetStudyReadingClaim(db, studyId) {
  if (!studyId) return false
  const { rowCount } = await db.query(
    `UPDATE study SET state = 'analyzed', updated_at = now()
      WHERE id = $1 AND state = 'reading'`,
    [studyId],
  )
  return rowCount > 0
}

// 'stranded', not 'analyzed': when the reservation under this claim is already
// terminal, putting the study back to 'analyzed' recreates the exact state
// that failed — claim succeeds, hold fails, reset, forever. Stranding it lets
// the next request take the fresh-claim path and finish under a new reservation.
async function strandStudyReadingClaim(db, studyId) {
  if (!studyId) return false
  const { rowCount } = await db.query(
    `UPDATE study SET state = 'stranded', updated_at = now()
      WHERE id = $1 AND state = 'reading'`,
    [studyId],
  )
  return rowCount > 0
}

/**
 * Return the state of a study this caller owns.
 *
 * A failed claim does not mean "buy another study." It can mean another request
 * won the same claim a millisecond earlier, or the document was already
 * delivered. The reading route checks this before charging anything new.
 */
async function ownedStudyState(db, { studyId, accountId, installId }) {
  if (!studyId) return null
  const identity = accountId
    ? { clause: 'account_id = $2', param: accountId }
    : { clause: 'install_id = $2 AND account_id IS NULL', param: installId }
  if (!identity.param) return null

  const { rows } = await db.query(
    `SELECT state FROM study WHERE id = $1 AND ${identity.clause}`,
    [studyId, identity.param],
  )
  return rows[0]?.state ?? null
}

async function ownedStudyAnalysis(db, { studyId, accountId, installId }) {
  if (!studyId) return null
  const identity = accountId
    ? { clause: 'account_id = $2', param: accountId }
    : { clause: 'install_id = $2 AND account_id IS NULL', param: installId }
  if (!identity.param) return null

  const { rows } = await db.query(
    `SELECT state, analysis, request_hash
       FROM study
      WHERE id = $1 AND ${identity.clause}`,
    [studyId, identity.param],
  )
  return rows[0] || null
}

/**
 * Recover the document already delivered for a study this caller owns.
 *
 * The shared document cache intentionally contains only verifier-approved
 * documents. The study row still owns the exact document that was delivered,
 * including a completed document that was not eligible for that shared cache.
 * A remembered study id must be able to recover those bytes without buying or
 * generating a second reading. Do not swallow query failures here: uncertainty
 * about whether an owned document exists must fail closed before fresh work.
 */
async function ownedStudyDocument(db, { studyId, accountId, installId }) {
  if (!studyId) return null
  const identity = accountId
    ? { clause: 'account_id = $2', param: accountId }
    : { clause: 'install_id = $2 AND account_id IS NULL', param: installId }
  if (!identity.param) return null

  const { rows } = await db.query(
    `SELECT document FROM study
      WHERE id = $1 AND ${identity.clause}
        AND state = 'done' AND document IS NOT NULL`,
    [studyId, identity.param],
  )
  return rows[0]?.document ?? null
}

/** The document was delivered. The claim is spent. */
async function finishStudy(db, studyId, details = {}) {
  await db.query(
    `UPDATE study
        SET state = 'done', analysis = COALESCE($2, analysis),
            document = COALESCE($3, document), level = COALESCE($4, level),
            completed_at = COALESCE(completed_at, now()), updated_at = now()
      WHERE id = $1`,
    [studyId, details.analysis ?? null, details.document ?? null, details.level ?? null],
  )
}

/**
 * The reading failed. Put the claim back so a retry can ride it.
 *
 * Without this, a man whose document failed validation would be charged a second
 * study to try again for something he never received.
 */
const MAX_RETRIES_PER_STUDY = 3

async function releaseStudyForRetry(db, studyId) {
  // COUNTED. An unconditional release is a free-generation machine: ride the
  // claim, disconnect mid-stream, the claim returns to 'analyzed', ride it
  // again — every attempt spending real Opus tokens and none of them ever
  // costing a study. Three attempts covers every honest failure (a validation
  // retry, a dropped connection, a crash) and closes the loop.
  // 'stranded', NOT 'done'. Marking an exhausted claim 'done' said a document
  // had been delivered when none had — the user was left with no reading, no
  // retry and no refund, and the client kept replaying a dead id. A distinct
  // state lets the route hand the credit back and lets Cole find these rows.
  const { rows } = await db.query(
    `UPDATE study
        SET state = CASE WHEN retries >= $2 THEN 'stranded' ELSE 'analyzed' END,
            retries = retries + 1,
            updated_at = now()
      WHERE id = $1 AND state = 'reading'
      RETURNING state`,
    [studyId, MAX_RETRIES_PER_STUDY])
  return rows[0]?.state ?? null
}

module.exports = {
  runPlainRead, runAnalyze, runQuickStudy, runGuidedStudy, makeRecorder, drainUsageWrites,
  UsageAccountingError, isUsageAccountingError, makeCache, preloadCache, writeCache,
  studyCost, openStudy, saveStudyAnalysis, saveStudyDocument,
  claimStudyForReading, resetStudyReadingClaim, strandStudyReadingClaim, ownedStudyState, ownedStudyDocument,
  finishStudy, releaseStudyForRetry,
  runAsk, runSermonAssist, askCountToday, MAX_RETRIES_PER_STUDY, cachedDocument,
  ownedStudyAnalysis,
  withHostedRetry,
}
