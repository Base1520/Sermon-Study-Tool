const TOOLS = Object.freeze({
  'word-study': { timeoutMs: 150000, fields: ['word', 'clauseText', 'reference'], studyCost: 0, dailyBucket: 'hosted-tools', dailyLimit: 100, reserveUsd: 0.2 },
  'eisegesis-check': { timeoutMs: 120000, maxInputBytes: 85000, fields: ['manuscriptText', 'passageContext'], studyCost: 0, dailyBucket: 'eisegesis-watchdog', dailyLimit: 150, reserveUsd: 0.4 },
  'get-cross-refs': { timeoutMs: 60000, fields: ['reference', 'mainTheme', 'biblicalThemes'], studyCost: 0, dailyBucket: 'hosted-tools', dailyLimit: 100, reserveUsd: 0.4 },
  'draft-sermon': { timeoutMs: 180000, fields: ['analysis', 'profile'], studyCost: 1, dailyBucket: 'heavy-tools', dailyLimit: 20, reserveUsd: 1.3 },
  'fetch-commentary': { timeoutMs: 60000, fields: ['reference', 'passageText', 'mainTheme'], studyCost: 0, dailyBucket: 'hosted-tools', dailyLimit: 100, reserveUsd: 0.4 },
  'group-guide-generate': { timeoutMs: 180000, fields: ['analysis', 'plainDoc'], studyCost: 1, dailyBucket: 'heavy-tools', dailyLimit: 20, reserveUsd: 2.6 },
  'group-guide-save': { timeoutMs: 180000, fields: ['analysis', 'plainDoc', 'guide'], studyCost: 1, dailyBucket: 'heavy-tools', dailyLimit: 20, reserveUsd: 1.3 },
  'series-synthesize': { timeoutMs: 150000, fields: ['series'], studyCost: 0, dailyBucket: 'hosted-tools', dailyLimit: 100, reserveUsd: 0.2 },
  'mission-brief': { timeoutMs: 60000, fields: ['analysis', 'draft'], studyCost: 0, dailyBucket: 'hosted-tools', dailyLimit: 100, reserveUsd: 0.6 },
})
module.exports = { TOOLS }
