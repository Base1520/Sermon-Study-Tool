const meter = require('../meter')
const modelAdmission = require('../model-admission')
const requestIdempotency = require('../request-idempotency')
const engine = require('../engine')
const { entitlementFor, upgradePrompt } = require('../entitlement')
const { billingPeriodFor } = require('../billing-period')
const { TOOLS, validateInput, runTool } = require('../hosted-tools')

function buildHandler({ db, tool, run = runTool, accounting = meter, admission = modelAdmission, sendAskClaimRefusal, sendIdempotentResult, AI_PROCESSING_CONSENT_VERSION }) {
  return async (req, res) => {
    const account = req.identity.account
    if (!account) return res.status(401).json({ error: 'ACCOUNT_REQUIRED', message: 'Sign in to your Operator account to use this tool.' })
    const ent = entitlementFor(account)
    if (!ent.paying) return res.status(402).json({ error: 'UPGRADE_REQUIRED', ...upgradePrompt(ent) })
    if (!AI_PROCESSING_CONSENT_VERSION || req.body?.aiConsentVersion !== AI_PROCESSING_CONSENT_VERSION) {
      return res.status(400).json({ error: 'AI_CONSENT_REQUIRED', message: 'Accept the AI-processing disclosure before using this tool.' })
    }
    let input, request
    try { input = validateInput(tool, req.body?.input) }
    catch (error) { return res.status(error.code === 'INPUT_TOO_LARGE' ? 413 : 400).json({ error: error.code || 'INVALID_INPUT', message: error.message }) }
    try {
      request = requestIdempotency.describe({ ownerId: account.id, route: 'hosted-tool', requestId: req.body?.requestId, payload: { tool, input: req.body.input } })
    } catch { return res.status(400).json({ error: 'REQUEST_ID_REQUIRED', message: 'A valid request identifier is required.' }) }
    const claim = await accounting.reserveAsk(db, {
      id: request.id, accountId: account.id, installId: req.identity.installId,
      modelRoute: 'hosted-tool', recurringAccess: true, freeLimit: 0, dailyLimit: TOOLS[tool].dailyLimit, dailyBucket: TOOLS[tool].dailyBucket,
      reserveUsd: TOOLS[tool].reserveUsd, requestHash: request.requestHash,
      planStudy: TOOLS[tool].studyCost === 1 ? { allowance: ent.allowance, ...billingPeriodFor(account) } : undefined,
    })
    if (!claim.ok && claim.reason === 'duplicate-request') {
      return sendIdempotentResult(res, requestIdempotency.classifyAskRow(claim.reservation, request.requestHash))
    }
    if (!claim.ok && claim.reason === 'plan-limit') {
      return res.status(402).json({ error: 'UPGRADE_REQUIRED', ...upgradePrompt(ent, { used: claim.used }), used: claim.used, allowance: claim.allowance })
    }
    if (!claim.ok && claim.reason === 'daily-limit') {
      const bucket = TOOLS[tool].dailyBucket
      const label = bucket === 'heavy-tools' ? 'Draft Sermon and Group Guide' : bucket === 'eisegesis-watchdog' ? 'Watchdog check' : 'Light tool'
      return res.status(429).json({ error: 'TOOL_DAILY_LIMIT', headline: `${label} daily limit reached`, message: `The ${TOOLS[tool].dailyLimit}-per-day ${label.toLowerCase()} limit resets as earlier requests leave the last 24 hours. Your saved work remains available.` })
    }
    if (!claim.ok) return sendAskClaimRefusal(res, claim)
    const heartbeat = setInterval(() => {
      accounting.heartbeatAskReservation(db, request.id).catch(() => {})
      accounting.heartbeatStudyReservation(db, request.id).catch(() => {})
      admission.heartbeat(db, request.id).catch(() => {})
    }, accounting.RESERVATION_HEARTBEAT_MS)
    heartbeat.unref?.()
    let produced = false
    try {
      const { result } = await run(db, { tool, input, accountId: account.id, installId: req.identity.installId, requestId: request.id })
      produced = true
      const actualUsd = await engine.studyCost(db, request.id)
      const settled = TOOLS[tool].studyCost === 0 ? true
        : await accounting.settleStudyReservation(db, { reservationId: request.id, actualUsd })
      if (!settled) throw new Error('Settlement failed')
      if (!await accounting.settleAskReservation(db, request.id, { response: result })) throw new Error('Settlement failed')
      return res.json(result)
    } catch (error) {
      const uncertain = produced || engine.isUsageAccountingError(error)
      if (TOOLS[tool].studyCost === 0) {
        // No monthly study reservation exists for this configuration.
      } else if (uncertain) {
        await accounting.settleStudyReservation(db, { reservationId: request.id, accountingUncertain: true }).catch(() => {})
      } else {
        await accounting.releaseStudyReservation(db, request.id).catch(() => {})
      }
      await accounting.releaseAskReservation(db, request.id, { accountingUncertain: uncertain }).catch(() => {})
      // Never forward provider messages: authentication/billing belongs to the
      // server, and cannot be repaired in the customer's API settings.
      return res.status(uncertain ? 503 : error?.code === 'INPUT_TOO_LARGE' ? 413 : 500).json({
        error: uncertain ? 'ACCOUNTING_UNAVAILABLE' : error?.code === 'INPUT_TOO_LARGE' ? 'INPUT_TOO_LARGE' : 'GENERATION_FAILED',
        message: uncertain ? 'The Operator could not record this result safely. Contact support before trying again.' : error?.code === 'INPUT_TOO_LARGE' ? 'This input exceeds the tool budget. Shorten the passage, profile, or conversation before trying again.' : 'The Operator could not finish this tool. Try again in a moment.',
      })
    } finally {
      clearInterval(heartbeat)
      await admission.finish(db, request.id).catch(() => {})
    }
  }
}
function mount(app, db, dependencies) {
  for (const tool of Object.keys(TOOLS)) {
    app.post(`/v1/${tool}`, dependencies.route(buildHandler({ db, tool, ...dependencies })))
  }
}
module.exports = { mount, buildHandler }
