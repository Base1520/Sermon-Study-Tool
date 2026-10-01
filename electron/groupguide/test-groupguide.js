#!/usr/bin/env node
'use strict'

const assert = require('assert')
const {
  generateGroupGuide,
  validateGroupGuide,
  renderGuideHtml,
  guideKeyFor,
  classifySourceNote,
  looksTruncatedSourceNote,
  GUIDE_JSON_SCHEMA,
  GroupGuideValidationError,
} = require('./index')

let passed = 0
let failed = 0

async function test(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`PASS  ${name}`)
  } catch (error) {
    failed += 1
    console.log(`FAIL  ${name}\n      ${error.message}`)
  }
}

const { fixture } = require('./test-fixture')

function compactFixture() {
  const full = fixture()
  return {
    reference: full.reference,
    title: full.title,
    bigIdea: full.bigIdea,
    openingPrompt: full.opening.prompt,
    openingLeaderNote: full.opening.leaderNote,
    stepSummaries: Object.fromEntries(
      full.steps.map((step) => [step.id, step.summary])
    ),
    questions: Object.fromEntries(
      full.questions.map((item) => [
        item.id,
        {
          covenantStep: item.covenantStep,
          passageAnchors: item.passageAnchors,
          participantPrompt: item.participantPrompt,
          answerClass: item.leaderKey.answerClass,
          conciseAnswer: item.leaderKey.conciseAnswer ?? '',
          textualEvidence: item.leaderKey.textualEvidence,
          acceptableRange: item.leaderKey.acceptableRange,
          disputedViews: item.leaderKey.disputedViews.map(
            (view) => `${view.view}: ${view.supportingEvidence.join(' ')}`
          ),
          answerLimits: item.leaderKey.answerLimits,
          pastoralGuidance: item.leaderKey.pastoralGuidance,
        },
      ])
    ),
    prayerPrompt: full.prayerPrompt,
  }
}

function scriptedClient(outputs) {
  const calls = []
  return {
    calls,
    createClient: () => ({
      messages: {
        create: async (request) => {
          calls.push(request)
          const output = outputs[calls.length - 1]
          return { content: [{ type: 'text', text: JSON.stringify(output) }] }
        },
      },
    }),
  }
}

async function main() {
  await test('valid guide preserves the 3/4/3 contract and eight steps', () => {
    const guide = validateGroupGuide(fixture(), { reference: 'Revelation 20:7-15' })
    assert.strictEqual(guide.questions.length, 10)
    assert.strictEqual(guide.steps.length, 8)
    assert.strictEqual(guide.questions.filter((item) => item.phase === 'observation').length, 3)
    assert.strictEqual(guide.questions.filter((item) => item.phase === 'interpretation').length, 4)
    assert.strictEqual(guide.questions.filter((item) => item.phase === 'application').length, 3)
  })

  await test('fixed question slots lock every question into its phase', () => {
    const raw = fixture()
    raw.questions = Object.fromEntries(raw.questions.map((item) => [item.id, item]))
    raw.questions.q8.phase = 'interpretation'
    const guide = validateGroupGuide(raw, { reference: raw.reference })
    assert.strictEqual(GUIDE_JSON_SCHEMA.properties.guideJson.type, 'string')
    assert.strictEqual(guide.questions[7].id, 'q8')
    assert.strictEqual(guide.questions[7].phase, 'application')
  })

  await test('compact provider shape expands into the full guide contract', () => {
    const raw = compactFixture()
    const guide = validateGroupGuide(raw, { reference: raw.reference })
    assert.strictEqual(guide.steps.length, 8)
    assert.strictEqual(guide.questions.length, 10)
    assert.strictEqual(guide.questions[7].phase, 'application')
    assert.strictEqual(guide.questions[7].leaderKey.conciseAnswer, null)
    assert.deepStrictEqual(
      guide.steps.find((step) => step.id === 'teach').questionIds,
      ['q9', 'q10']
    )
  })

  await test('application questions never receive a correct personal answer', () => {
    const raw = fixture()
    raw.questions[7].leaderKey.conciseAnswer = 'The participant should say this.'
    assert.throws(
      () => validateGroupGuide(raw, { reference: raw.reference }),
      GroupGuideValidationError
    )
  })

  await test('a question cannot smuggle a disputed conclusion', () => {
    const raw = fixture()
    raw.questions[3].participantPrompt = 'Why is this the same battle as Revelation 19?'
    assert.throws(
      () => validateGroupGuide(raw, { reference: raw.reference }),
      GroupGuideValidationError
    )
  })

  await test('a Revelation guide cannot flatten the seven churches into one pressured audience', () => {
    const raw = fixture()
    raw.steps[0].summary = 'This vision assured a pressured church that the real enemy is doomed.'
    assert.throws(
      () => validateGroupGuide(raw, { reference: raw.reference }),
      (error) =>
        error instanceof GroupGuideValidationError &&
        /mixed churches/.test(error.message)
    )
  })

  await test('source notes are classified conservatively', () => {
    assert.strictEqual(
      classifySourceNote('Historic premil: chapter 19 and 20 are sequential.'),
      'disputed'
    )
    assert.strictEqual(
      classifySourceNote('Reading rule: do not flatten apocalyptic into a datable timeline.'),
      'interpretive'
    )
    assert.strictEqual(
      classifySourceNote('Genre: apocalyptic.'),
      'background'
    )
  })

  await test('truncated vault fragments are refused', () => {
    assert.strictEqual(looksTruncatedSourceNote('Reading rule: the scene is liturgy carrying theology - the.'), true)
    assert.strictEqual(looksTruncatedSourceNote('Genre: apocalyptic.'), false)
  })

  await test('participant PDF omits the answer key; leader PDF includes it', () => {
    const participant = renderGuideHtml(fixture(), 'participant')
    const leader = renderGuideHtml(fixture(), 'leader')
    assert.ok(!participant.includes('Leader answer:'))
    assert.ok(leader.includes('Leader answer:'))
    assert.ok(participant.includes('COVENANT GROUP GUIDE'))
    assert.ok(leader.includes('PASTORAL — NO SINGLE ANSWER'))
  })

  await test('cache key changes when the passage analysis changes', () => {
    const analysis = {
      reference: 'Revelation 20:7-15',
      passageText: 'The passage text.',
      phrases: [],
    }
    assert.notStrictEqual(
      guideKeyFor(analysis),
      guideKeyFor({ ...analysis, passageText: 'Different passage text.' })
    )
  })

  await test('generation runs a draft pass and a verification pass', async () => {
    const raw = fixture()
    const harness = scriptedClient([raw, raw])
    const guide = await generateGroupGuide({
      analysis: {
        reference: raw.reference,
        passageText: '7 When the thousand years are ended ... 15 the lake of fire.',
        phrases: [],
      },
      plainDoc: null,
      apiKey: 'test-key',
      createClient: harness.createClient,
      retry: (fn) => fn(),
      parse: (response) => JSON.parse(response.content[0].text),
    })
    assert.strictEqual(harness.calls.length, 2)
    assert.strictEqual(harness.calls[0].output_config.effort, 'low')
    assert.strictEqual(harness.calls[0].output_config.format.type, 'json_schema')
    assert.ok(harness.calls[0].max_tokens >= 12000)
    assert.strictEqual(guide.verification.status, 'verified')
  })

  await test('a failed draft is returned to the model for correction', async () => {
    const raw = fixture()
    const invalid = fixture()
    invalid.questions[6].leaderKey.conciseAnswer = null
    const harness = scriptedClient([invalid, raw, raw])
    const guide = await generateGroupGuide({
      analysis: {
        reference: raw.reference,
        passageText: '7 When the thousand years are ended ... 15 the lake of fire.',
        phrases: [],
      },
      plainDoc: null,
      apiKey: 'test-key',
      createClient: harness.createClient,
      retry: (fn) => fn(),
      parse: (response) => JSON.parse(response.content[0].text),
    })
    assert.strictEqual(harness.calls.length, 3)
    assert.ok(harness.calls[1].messages[0].content.includes('CORRECT THIS INVALID DRAFT'))
    assert.strictEqual(guide.verification.status, 'verified')
  })

  console.log(`\n${passed}/${passed + failed} passed`)
  if (failed) process.exit(1)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
