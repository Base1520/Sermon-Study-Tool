const { WATCHDOG_MAX_CHARS, WATCHDOG_FULL_MAX_CHARS } = require('../../electron/plainread/hosted-tool-input')
// Server-owned prompts copied from the desktop handlers. Client inputs are data only.
const { parseModelJSON } = require('../../electron/plainread/runtime')
const { generateGroupGuide, verifyGroupGuideDraft } = require('../../electron/groupguide')
const { validateCommentarySynthesis } = require('../../electron/commentary-contract')
const { retrieveCommentary } = require('./commentary')
// No provider retries: every response is accounted before parsing. Group-guide's
// bounded validation loop remains; its four-call ceiling is reserved up front.
const withRetry = (operation) => operation()
const operations = {
  async 'word-study'({ word, clauseText, reference }, client) {
  const response = await withRetry(() => client.messages.create({
    model: 'claude-opus-4-8',
    max_tokens: 1800,
    output_config: {
      effort: 'low',
      format: {
        type: 'json_schema',
        schema: {
          type: 'object',
          additionalProperties: false,
          required: [
            'word',
            'original',
            'transliteration',
            'strongs',
            'gloss',
            'parsing',
            'semanticRange',
            'translationNote',
            'whyItMatters',
            'confidence',
            'limits',
            'keyUses',
          ],
          properties: {
            word: { type: 'string' },
            original: { type: 'string' },
            transliteration: { type: 'string' },
            strongs: { type: 'string' },
            gloss: { type: 'string' },
            parsing: { type: 'string' },
            semanticRange: { type: 'string' },
            translationNote: { type: 'string' },
            whyItMatters: { type: 'string' },
            confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
            limits: { type: 'string' },
            keyUses: { type: 'array', items: { type: 'string' } },
          },
        },
      },
    },
    messages: [{
      role: 'user',
      content: `Provide a source-disciplined word study for the English word "${word}" as it appears in ${reference}: "${clauseText}".

Identify the underlying Hebrew or Greek form and lemma only when you can do so
from this exact context. If the English word represents more than one original
word, or the form is uncertain, say so and lower confidence. Never derive
meaning from a word's roots, parts, or history. Immediate syntax and usage
control the meaning. Do not import every dictionary gloss into this verse.

"semanticRange" explains the legitimate range and which sense the sentence
selects. "translationNote" compares the displayed English form with the
original grammar and explains any difference in tense, voice, number, syntax,
or idiom. If the rendering is straightforward, say that briefly. For a proper
name, explain that it is transliterated rather than translated.
"whyItMatters" gives 1-2 direct sentences on what this exact word contributes
to the verse's argument or image. It is not a sermon application.
"limits" names what this word study cannot prove. "keyUses" lists no more than
two references using the same lemma, not merely the same English translation.
Use "uncertain" for a Strong's number you cannot identify responsibly.`,
    }],
  }))
  if (response?.stop_reason === 'max_tokens') {
    throw new Error('The word study was cut off before it finished.')
  }
  const result = parseModelJSON(response)
  return result

  },
  async 'eisegesis-check'({ manuscriptText, passageContext }, client) {
    const checkedText = manuscriptText.slice(0, WATCHDOG_FULL_MAX_CHARS)
    const response = await client.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: checkedText.length > WATCHDOG_MAX_CHARS ? 4000 : 1500,
      messages: [{
        role: 'user',
        content: `You are an exegetical watchdog reviewing a sermon manuscript. The passage being preached is ${passageContext.reference}.

Established meaning from the text analysis:
- Main theme: ${passageContext.mainTheme}
- Key clauses: ${(passageContext.phrases ?? []).slice(0, 8).map(p => `[${p.type}] "${p.text.slice(0, 80)}"`).join(' | ')}

SERMON MANUSCRIPT:
${checkedText}

Identify interpretive problems. Be thorough — flag heresy, theological error, eisegesis, prooftexting, anachronism, word fallacies, and drift. Types:
- EISEGESIS: Reading modern concepts or the preacher's personal theology INTO the text — not actually there
- PROOFTEXTING: Using the passage ripped from its literary or historical context to prove a point it isn't making
- ANACHRONISM: Applying a meaning the original audience could not have understood
- WORD_FALLACY: Misusing etymology or root meanings (etymological fallacy, ignoring semantic range)
- DRIFT: The sermon point drifts from what the text is actually claiming — subtly off-center

Return ONLY valid JSON, no markdown fences:
{"flags":[{"quotedText":"exact phrase from manuscript, 5-20 words","type":"EISEGESIS|PROOFTEXTING|ANACHRONISM|WORD_FALLACY|DRIFT","severity":"HIGH|MEDIUM|LOW","issue":"one sentence identifying the specific problem","suggestion":"one sentence correction faithful to what the text is actually saying"}]}

Flag each problem sentence once only, under the single type that fits best; never report the same words twice. Read to the end before answering. Report at most 20 flags, the most serious first. If no problems exist, return {"flags":[]}.`,
      }],
    })
    if (response?.stop_reason === 'max_tokens') throw new Error('The flag check was cut off before it finished.')

    // The reader is told how much was read. Never report more than was sent.
    return { ...parseModelJSON(response), checkedChars: checkedText.length }
  },
  async 'get-cross-refs'({ reference, mainTheme, biblicalThemes }, client) {
  const response = await withRetry(() => client.messages.create({
    model: 'claude-sonnet-4-6',
    max_tokens: 512,
    messages: [{
      role: 'user',
      content: `Given the passage ${reference} with theme "${mainTheme}" and themes: ${biblicalThemes.join(', ')}, suggest 5 cross-reference passages that illuminate the same theme. Return ONLY a JSON array: [{"reference":"Rom 3:23","reason":"one sentence on connection"}]. No markdown.`,
    }],
  }))
  return parseModelJSON(response)
  },
  async 'draft-sermon'({ analysis, profile }, client, preflight = false) {
  const search = process.env.HOSTED_DRAFT_WEB_SEARCH === 'true'
  const searchOptions = search ? { tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 2 }] } : {}
  // Replay the exact prompt builders with maximum-size intermediate memos,
  // against a separate budget, before dispatching the first paid pass.
  if (!preflight) {
    const preview = require('./model-budget').budgetClient({ messages: { create: async () => ({ content: [{ type: 'text', text: '\\'.repeat(16383) }] }) } }, 'draft-sermon')
    await operations['draft-sermon']({ analysis, profile }, preview, true)
  }
  let clipped = false
  const memo = response => {
    let text = response.content.filter(b => b.type === 'text').map(b => b.text).join('\n')
    // JSON-encoded memo bytes (including escaping) are bounded for later passes.
    while (Buffer.byteLength(JSON.stringify(text)) > 32768) {
      clipped = true
      text = text.slice(0, Math.floor(text.length * .9))
    }
    return text
  }
  const book = analysis.reference?.replace(/\s+\d.*/, '').trim() ?? ''
  const relevantSermons = (profile?.sermons ?? [])
    .filter(s => s.title.toLowerCase().includes(book.toLowerCase()))
    .slice(0, 2)
    .map(s => `"${s.title}":\n${s.text.slice(0, 2000)}`)

  const preacherContext = profile ? `
Preacher profile:
- Identity: ${profile.identity}
- Theology: ${profile.theology}
- Hermeneutics: ${profile.hermeneutics}
- Preaching method: ${profile.preachingMethod}
- Congregation: ${profile.congregation}
${profile.learnedInsights?.length > 0 ? `- Known tendencies: ${profile.learnedInsights.slice(0, 5).join('; ')}` : ''}
${relevantSermons.length > 0 ? `Past sermons on ${book}:\n${relevantSermons.join('\n\n')}` : ''}

IMPORTANT: Filter every suggestion, application, and structure choice through this preacher's hermeneutics and theology. Do not recommend interpretive approaches that contradict their stated convictions.
` : ''

  const passageContext = `Passage: ${analysis.reference}
Main theme: ${analysis.mainTheme}

Phrases:
${analysis.phrases?.map(p => `- [${p.type}] "${p.text}"${p.theologicalNote ? ` — ${p.theologicalNote}` : ''}`).join('\n') ?? ''}

Outline from analysis:
${analysis.outline?.map(o => `${o.point} ${o.label}${(o.sub ?? []).map(s => `\n  ${s.point} ${s.label}`).join('')}`).join('\n') ?? ''}

${analysis.culturalNotes?.length > 0 ? `Cultural notes:\n${analysis.culturalNotes.map(n => `- ${n.term}: ${n.explanation}`).join('\n')}` : ''}`

  // OFF uses supplied text only. ON adds at most six searches ($.06 fees)
  // inside the $1.30 reserve; provider search-result input makes this a soft
  // reserve, not a guaranteed ceiling. Enable only after the product decision.

  // ── Agent 1: Exegetical ─────────────────────────────────────────────────────
  // Focuses on the text itself — Greek/Hebrew lexical data, grammar, syntax,
  // verified word meanings, natural structural divisions, and emotional register.
  const exegeticalResponse = await withRetry(() => client.messages.create({
    ...searchOptions,
    model: 'claude-sonnet-4-6',
    max_tokens: 2048,
    system: `You are a biblical exegete with expertise in Greek and Hebrew. Your job is to produce a focused exegetical memo on a passage covering four areas:

1. LEXICAL & GRAMMATICAL ANALYSIS
   - Original language terms and their semantic range
   - Grammatical function (tense, mood, aspect, voice, syntax)
   - How key words are used elsewhere in the same author's writing
   ${search ? 'Search for lexical data when needed; cite only sources actually returned by search.' : 'Use only the supplied passage. Do not invent source attributions or cite reference works from memory.'}

2. NATURAL STRUCTURAL DIVISIONS
   - Identify how many distinct moves or arguments the text itself makes — not how many points would be homiletically convenient, but how many the text has
   - Label each division with a brief description
   - Explain WHY these are the natural breaks (change of subject, conjunction, shift in person/tense, etc.)
   - The number should be determined entirely by the text — it could be 2, 5, or 7

3. EMOTIONAL & TONAL REGISTER
   - What is the emotional atmosphere of this passage? (e.g., urgent warning, tender comfort, triumphant declaration, anguished lament, solemn awe, joyful celebration, earnest pleading)
   - What specific words, rhythms, or grammatical constructions signal this tone?
   - How should the preacher feel delivering this text — and how should the congregation feel receiving it?
   - Note any tonal shifts within the passage

4. AUTHOR'S RHETORICAL INTENT
   - What is the author trying to do to the reader? (convince, comfort, warn, exhort, instruct, worship, lament?)
   - What response is the text designed to evoke?

Do NOT make application. Stay strictly in the world of the text.`,
    messages: [{ role: 'user', content: `Produce an exegetical memo for this passage:\n\n${passageContext}` }],
  }))

  // Collect exegetical text (skip tool_use blocks)
  const exegeticalMemo = memo(exegeticalResponse)

  // ── Agent 2: Theological ────────────────────────────────────────────────────
  // Takes the exegetical memo and builds out the biblical-theological meaning —
  // canonical connections, doctrinal weight, redemptive-historical placement.
  const theologicalResponse = await withRetry(() => client.messages.create({
    ...searchOptions,
    model: 'claude-sonnet-4-6',
    max_tokens: 2048,
    system: `You are a biblical theologian specializing in redemptive-historical and canonical interpretation. Your job is to produce a theological memo that builds on a provided exegetical analysis.

Your memo should address:
- Where this passage fits in the redemptive-historical storyline (Creation → Fall → Redemption → New Creation)
- Key doctrinal themes and their weight (justification, union with Christ, covenant, etc.)
- Cross-canonical connections — how does this passage echo or fulfill earlier Scripture, and what later Scripture it illuminates
- The Christological center: how does this passage point to or flow from Christ's person and work

${search ? 'Search for relevant theological scholarship; cite only sources actually returned by search.' : 'Use only the supplied text and memo. Do not invent source attributions or cite reference works from memory.'}

Do NOT make application. Stay in the world of meaning, not practice.`,
    messages: [{
      role: 'user',
      content: `Produce a theological memo for this passage. Build on the exegetical memo provided.

${passageContext}

EXEGETICAL MEMO:
${exegeticalMemo}`
    }],
  }))

  const theologicalMemo = memo(theologicalResponse)

  // ── Agent 3: Homiletical (Opus) ─────────────────────────────────────────────
  // Synthesizes both memos + preacher profile → full sermon outline JSON
  const systemPrompt = `You are a master homiletician. You receive two expert memos — one exegetical, one theological — and synthesize them into a full sermon outline tailored to a specific preacher's style and theology.

CRITICAL RULES:
${search ? 'Cite only sources actually returned by search or supplied in the memos.' : 'Use only the supplied text and memos. Do not invent source attributions or cite reference works from memory.'}
- The number of sermon points MUST match the natural structural divisions identified in the exegetical memo — not more, not fewer. If the text has 2 moves, the sermon has 2 points. If it has 5, it has 5. Never force a passage into a predetermined point count.
- The emotional register identified in the exegetical memo MUST shape the entire sermon — tone of the title, introduction hook, how points are worded, the weight of the application, and the landing of the conclusion. A lament passage preaches differently than a triumphant one.
- Points emerge from the text, never imposed on it.
- Alliterative where natural — parallel structure that is easy to remember.
- Rich exegesis paired with concrete, universal application relatable to any listener.
- Christocentric — all roads lead to the gospel.
- Application is specific and practical, never generic platitudes.

${preacherContext}

Return ONLY valid JSON with no markdown:
{
  "title": "Sermon title (its tone should match the emotional register of the passage)",
  "emotionalRegister": "1-2 words describing the passage's tone (e.g. 'triumphant declaration', 'tender comfort', 'urgent warning')",
  "mainIdea": "The big idea in one sentence",
  "introduction": "2-3 sentence hook that opens with the emotional world of the text before moving to the passage",
  "points": [
    {
      "point": "I. Point label — count determined by the text's natural divisions",
      "explanation": "What this point argues from the text (draw from exegetical memo)",
      "keyVerses": ["v.1", "v.2"],
      "application": "Concrete, universal application — specific situations any listener could face",
      "illustration": "Suggested illustration angle that matches the emotional tone"
    }
  ],
  "conclusion": "Landing that carries the emotional weight of the passage to its natural resolution",
  "gospelBridge": "The explicit Christological connection"
}`

  const homileticalResponse = await withRetry(() => client.messages.create({
    ...searchOptions,
    model: 'claude-opus-4-8',
    max_tokens: 4096,
    system: [{ type: 'text', text: systemPrompt, cache_control: { type: 'ephemeral' } }],
    messages: [{
      role: 'user',
      content: `Draft a sermon outline for ${analysis.reference}.

${passageContext}

EXEGETICAL MEMO:
${exegeticalMemo}

THEOLOGICAL MEMO:
${theologicalMemo}`
    }],
  }))

  if (preflight) return null
  const result = parseModelJSON(homileticalResponse)
  if (clipped) throw new Error('Draft memos exceeded the supported length. The draft could not be completed in full.')
  return result
  },
  async 'fetch-commentary'({ reference, passageText, mainTheme }, client) {
  const retrieved = await retrieveCommentary({ reference, passageText, mainTheme })
  const sources = retrieved.sources
  if (!sources.length) return { ...retrieved, voices: [] }
  const response = await withRetry(() => client.messages.create({
    model: 'claude-sonnet-4-6',
    max_tokens: 2000,
    messages: [{
      role: 'user',
      content: `Synthesize only the retrieved public-domain excerpts below for ${reference} (main theme: "${mainTheme}").

Return ONLY valid JSON, no markdown:
{
  "voices": [
    {
      "name": "exact retrieved author name",
      "era": "publication year",
      "claims": [
        {
          "text": "one concise claim supported by the excerpts",
          "provenance": "THEOLOGICAL SYNTHESIS",
          "citationIds": ["SRC:source-id:chunk-id"]
        }
      ]
    }
  ],
  "convergence": {
    "text": "one supported sentence",
    "provenance": "THEOLOGICAL SYNTHESIS",
    "citationIds": ["all supporting citation IDs"]
  },
  "divergence": null
}

Rules:
- Use only the excerpts below. Do not rely on memory or outside knowledge.
- Every non-empty claim must cite one or more supplied citation IDs.
- Never invent a citation ID, quotation, author, position, agreement, or disagreement.
- Use THEOLOGICAL SYNTHESIS for your prose. SOURCE TEXT is reserved for verbatim excerpts rendered separately.
- Omit a voice without substantive passage-specific support.
- Return convergence or divergence as null unless the cited excerpts actually establish it.

RETRIEVED EXCERPTS:
${sources.map(source => [
  `[${source.citationId}]`,
  `${source.author}, ${source.title} (${source.publicationYear}), ${source.locator}`,
  source.excerpt,
].join('\n')).join('\n\n---\n\n')}`,
    }],
  }))
  const synthesis = validateCommentarySynthesis(parseModelJSON(response), sources)
  return {
    status: 'grounded',
    message: 'Synthesized only from the cited local excerpts.',
    sources,
    ...synthesis,
  }
  },
  async 'group-guide-generate'({ analysis, plainDoc, guide }, client) {
  return generateGroupGuide({ analysis, plainDoc, guide, apiKey: 'server-client', createClient: () => client, retry: withRetry, parse: parseModelJSON })

  },
  async 'group-guide-save'({ analysis, plainDoc, guide }, client) {
  return verifyGroupGuideDraft({ analysis, plainDoc, guide, apiKey: 'server-client', createClient: () => client, retry: withRetry, parse: parseModelJSON })

  },
  async 'series-synthesize'({ series }, client) {
  const passageSummaries = series.passages.map((p, i) =>
    `Week ${i + 1}: ${p.reference}\nTheme: ${p.mainTheme}\nThemes: ${(p.biblicalThemes ?? []).join(', ')}\nOutline: ${(p.outline ?? []).map(o => `${o.point} ${o.label}`).join(' | ')}`
  ).join('\n\n')

  const response = await withRetry(() => client.messages.create({
    model: 'claude-opus-4-8',
    max_tokens: 2000,
    messages: [{
      role: 'user',
      content: `You are a biblical theologian and homiletician analyzing a sermon series called "${series.name}".

Passages in the series:
${passageSummaries}

Provide a synthesis of this series. Return ONLY valid JSON, no markdown:
{
  "seriesArc": "2-3 sentences describing the theological progression and narrative arc across all passages",
  "unifyingTheme": "the single thread that ties every passage together",
  "weekByWeek": [
    { "reference": "passage ref", "role": "how this week fits the larger arc (1 sentence)", "distinctiveContribution": "what this week uniquely adds (1 sentence)" }
  ],
  "recurringThemes": ["theme that appears across multiple passages"],
  "suggestedSeriesTitle": "a compelling title for the whole series",
  "introductionIdeas": "2-3 sentences on how to introduce the whole series on week 1",
  "conclusionIdeas": "2-3 sentences on how to land the final week with the full weight of everything that came before"
}`
    }],
  }))
  return parseModelJSON(response)
  },
  async 'mission-brief'({ analysis, draft }, client) {
  const response = await withRetry(() => client.messages.create({
    model: 'claude-sonnet-4-6',
    max_tokens: 1400,
    messages: [{
      role: 'user',
      content: `You are writing a "Mission Brief" — a one-page, 5-paragraph sermon summary in military OPORD discipline, for a pastor to review before preaching ${analysis.reference}.

Passage theme: ${analysis.mainTheme}
${analysis.authorIntent ? `Author's intent: ${analysis.authorIntent.doing} — ${analysis.authorIntent.inOrderThat}` : ''}
Outline: ${(analysis.outline ?? []).map(o => `${o.point} ${o.label}`).join(' | ')}
${draft ? `Sermon draft/manuscript excerpt:\n${String(draft).slice(0, 3000)}` : ''}

Return ONLY valid JSON, no markdown:
{
  "situation": "3-4 sentences: the text's context — author, audience, occasion, and what's at stake in the passage",
  "mission": "2 sentences: the big idea as task + purpose — 'Proclaim X in order that the congregation Y'",
  "execution": "4-6 sentences: the sermon's movements in order, each with its key verse anchor",
  "sustainment": "2-3 sentences: the illustrations, applications, and supporting material that carry the weight",
  "commandSignal": "2-3 sentences: the call to response — what the hearer must do, and the gospel note it lands on"
}`,
    }],
  }))
  return parseModelJSON(response)
  },
}
module.exports = { operations }
