const Anthropic = require('@anthropic-ai/sdk')
const engine = require('./engine')
const { projectToolInput, validateInputShape } = require('../../electron/plainread/hosted-tool-input')
const { operations } = require('./hosted-tool-prompts')

// Byte budgets bound model input, not just HTTP transport. Reserves include the
// complete pipeline, generated intermediate text, and bounded web searches.
const { TOOLS } = require('../../electron/plainread/hosted-tools-registry')

function validateInput(tool, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Tool input is required.')
  if (Object.keys(input).some(key => !TOOLS[tool].fields.includes(key))) throw new Error('Unsupported tool input field.')
  if (Buffer.byteLength(JSON.stringify(input)) > (TOOLS[tool].maxInputBytes ?? 60_000)) {
    const error = new Error('That tool input is too large. Use a shorter passage or manuscript.')
    error.code = 'INPUT_TOO_LARGE'
    throw error
  }
  validateInputShape(input)
  const requiredText = (value) => typeof value === 'string' && value.trim().length > 0
  const analysis = value => value && requiredText(value.reference)
  let valid = false
  switch (tool) {
    case 'word-study': valid = ['word', 'clauseText', 'reference'].every(key => requiredText(input[key])); break
    case 'eisegesis-check': valid = requiredText(input.manuscriptText) && analysis(input.passageContext); break
    case 'get-cross-refs': valid = requiredText(input.reference) && Array.isArray(input.biblicalThemes); break
    case 'fetch-commentary': valid = requiredText(input.reference); break
    case 'draft-sermon': case 'mission-brief': valid = analysis(input.analysis); break
    case 'group-guide-generate': case 'group-guide-save': valid = analysis(input.analysis) && requiredText(input.analysis.passageText) && (tool.endsWith('generate') || !!input.guide); break
    case 'series-synthesize': valid = requiredText(input.series?.name) && Array.isArray(input.series?.passages) && input.series.passages.length > 0; break
  }
  if (!valid) throw new Error('Required tool input is missing.')
  return projectToolInput(tool, input)
}

async function runTool(db, { tool, input, accountId, installId, requestId }, {
  createClient = () => new Anthropic.default({ apiKey: process.env.ANTHROPIC_API_KEY, maxRetries: 0 }),
  operation = operations[tool],
} = {}) {
  const pending = []
  const record = engine.makeRecorder(db, { accountId, installId, studyId: requestId, reference: input.reference || input.analysis?.reference }, pending)
  let accountingError = null
  let modelCalls = 0
  const provider = require('./model-budget').budgetClient(createClient(), tool)
  const client = { messages: { create: async (params) => {
    // Group-guide validation must not retry a failed accounting write.
    if (accountingError) throw accountingError
    modelCalls++
    let response
    try { response = await provider.messages.create(params) }
    catch (error) {
      // Budget refusals happen before dispatch and incur no provider spend.
      if (error?.code === 'INPUT_TOO_LARGE') { modelCalls--; throw error }
      // A transport failure may follow provider acceptance. With no returned
      // usage, retain the full reserve instead of pretending the call was free.
      if (!Number.isInteger(error?.status)) {
        accountingError = new engine.UsageAccountingError('Provider completion could not be confirmed.')
        throw accountingError
      }
      throw error
    }
    if (!response.usage || !Number.isFinite(response.usage.input_tokens) || !Number.isFinite(response.usage.output_tokens)) {
      accountingError = new engine.UsageAccountingError('Provider usage was unavailable.')
      throw accountingError
    }
    record(`hosted-tool.${tool}`, response.usage, params.model)
    // The shared token price table does not include server-tool charges.
    const searches = response.usage.server_tool_use?.web_search_requests || 0
    if (searches) pending.push(db.query(
      `INSERT INTO usage_event (account_id, study_id, label, model, input_tokens, output_tokens, usd, install_id)
       VALUES ($1,$2,$3,$4,0,0,$5,$6)`,
      [accountId, requestId, `hosted-tool.${tool}.web-search`, params.model, searches * 0.01, installId],
    ).then(() => null, error => error))
    try { await engine.drainUsageWrites(pending) } catch (error) { accountingError = error; throw error }
    return response
  } } }
  try { return { result: await operation(input, client), modelCalls } }
  finally {
    await engine.drainUsageWrites(pending)
    if (accountingError) throw accountingError
  }
}
module.exports = { TOOLS, validateInput, runTool }
