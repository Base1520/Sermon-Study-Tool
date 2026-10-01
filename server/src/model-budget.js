// Conservative token bound: one UTF-8 byte per token, plus framing, at the
// cache-write rate. Aggregate caps include prompts, schemas and intermediate
// model output on every pass. Charge attempts before dispatch (also on errors).
const { ratesFor } = require('../../electron/plainread/usage')
const PLANS = {
  read: { calls: 4, bytes: 120000, outputUsd: .45, reserve: 1.30 },
  analyze: { calls: 4, bytes: 340000, outputUsd: .49, reserve: 2.62 },
  'quick-study': { calls: 1, bytes: 18000, outputUsd: .006, reserve: .03, model: 'claude-haiku-4-5' },
  'guided-study': { calls: 6, bytes: 54000, outputUsd: .032, reserve: .10, model: 'claude-haiku-4-5' },
  ask: { calls: 1, bytes: 24000, outputUsd: .04, reserve: .20 },
  'sermon-assist-grounded': { calls: 1, bytes: 24000, outputUsd: .045, reserve: .20 },
  'sermon-assist-general': { calls: 1, bytes: 8000, outputUsd: .045, reserve: .10 },
  'group-guide-generate': { calls: 4, bytes: 152000, outputUsd: 64000 * 25 / 1e6, reserve: 2.60 },
  'group-guide-save': { calls: 2, bytes: 76000, outputUsd: 32000 * 25 / 1e6, reserve: 1.30 },
  'draft-sermon': { searchUsd: .06, calls: 3, bytes: 150000, outputUsd: (4096 * 25 + 4096 * 15) / 1e6, reserve: 1.30 },
  'series-synthesize': { calls: 1, bytes: 23000, outputUsd: .05, reserve: .20 },
  'word-study': { calls: 1, bytes: 24000, outputUsd: .045, reserve: .20 },
  'eisegesis-check': { calls: 1, bytes: 60000, outputUsd: .0225, reserve: .30, model: 'claude-sonnet-4-6' },
  'get-cross-refs': { calls: 1, bytes: 60000, outputUsd: .00768, reserve: .40, model: 'claude-sonnet-4-6' },
  'fetch-commentary': { calls: 1, bytes: 60000, outputUsd: .03, reserve: .40, model: 'claude-sonnet-4-6' },
  'mission-brief': { calls: 1, bytes: 60000, outputUsd: .021, reserve: .60, model: 'claude-sonnet-4-6' },
}
function worstCase(plan) { return plan.bytes * ratesFor(plan.model).in * 1.25 / 1e6 + plan.outputUsd + (plan.searchUsd || 0) }
function budgetClient(client, route) {
  const plan = PLANS[route]
  let calls = 0, bytes = 0, outputUsd = 0, spentUsd = 0
  const messages = {}
  for (const method of ['create', 'stream']) messages[method] = (params, ...rest) => {
    const rate = ratesFor(params.model)
    const size = Buffer.byteLength(JSON.stringify(params)) + 1024
    const output = params.max_tokens * rate.out / 1e6
    // Search input is provider-controlled: the opt-in Draft reserve is soft.
    const searchAllowed = route === 'draft-sermon' && process.env.HOSTED_DRAFT_WEB_SEARCH === 'true'
      && params.tools?.length === 1 && params.tools[0].type === 'web_search_20250305'
      && params.tools[0].name === 'web_search' && params.tools[0].max_uses === 2
    const cost = size * rate.in * 1.25 / 1e6 + output + (searchAllowed ? .02 : 0)
    if ((params.tools?.length && !searchAllowed) || !Number.isFinite(output) || calls + 1 > plan.calls || bytes + size > plan.bytes || outputUsd + output > plan.outputUsd + 1e-9 || spentUsd + cost > plan.reserve + 1e-9) {
      throw Object.assign(new Error('That input exceeds this tool’s safe model budget. Use a shorter passage or conversation.'), { code: 'INPUT_TOO_LARGE' })
    }
    calls++; bytes += size; outputUsd += output; spentUsd += cost
    return client.messages[method](params, ...rest)
  }
  return { messages }
}
function budgetClientFactory(route, createClient) {
  let client
  return apiKey => client ||= budgetClient(createClient(apiKey), route)
}
module.exports = { PLANS, worstCase, budgetClient, budgetClientFactory }
