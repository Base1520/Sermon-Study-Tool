function leaderKey(answerClass, answer = 'The passage states the answer directly.') {
  return {
    answerClass,
    conciseAnswer: answerClass === 'PASTORAL_OPEN' ? null : answer,
    textualEvidence: ['The supplied passage names this explicitly.'],
    acceptableRange: answerClass === 'PASTORAL_OPEN'
      ? ['A response tied to the passage is faithful.']
      : ['Equivalent wording that preserves the text.'],
    disputedViews: answerClass === 'DISPUTED'
      ? [
          { view: 'One reading', supportingEvidence: ['One feature supports it.'] },
          { view: 'Another reading', supportingEvidence: ['Another feature supports it.'] },
        ]
      : [],
    answerLimits: ['Do not claim more than the passage establishes.'],
    pastoralGuidance: 'Let anyone pass on a personal question.',
  }
}

function question(id, phase, covenantStep, answerClass) {
  return {
    id,
    phase,
    covenantStep,
    passageAnchors: ['20:7-15'],
    participantPrompt: `What does question ${id} ask you to notice?`,
    embeddedClaims: [
      { claim: 'The passage contains the named scene.', status: 'sourced', source: 'passage' },
    ],
    leaderKey: leaderKey(answerClass),
  }
}

function fixture() {
  const questions = [
    question('q1', 'observation', 'contextualize', 'TEXT_EXPLICIT'),
    question('q2', 'observation', 'verify', 'TEXT_EXPLICIT'),
    question('q3', 'observation', 'examine', 'TEXT_EXPLICIT'),
    question('q4', 'interpretation', 'observe', 'INTERPRETATION_BOUNDED'),
    question('q5', 'interpretation', 'verify', 'INTERPRETATION_BOUNDED'),
    question('q6', 'interpretation', 'name', 'INTERPRETATION_BOUNDED'),
    question('q7', 'interpretation', 'anchor', 'DISPUTED'),
    question('q8', 'application', 'navigate', 'PASTORAL_OPEN'),
    question('q9', 'application', 'teach', 'PASTORAL_OPEN'),
    question('q10', 'application', 'teach', 'PASTORAL_OPEN'),
  ]
  const assignments = {
    contextualize: ['q1'],
    observe: ['q4'],
    verify: ['q2', 'q5'],
    examine: ['q3'],
    name: ['q6'],
    anchor: ['q7'],
    navigate: ['q8'],
    teach: ['q9', 'q10'],
  }
  return {
    reference: 'Revelation 20:7-15',
    title: 'The End of Every Enemy',
    bigIdea: 'God brings evil, judgment, and death to their final end.',
    opening: {
      prompt: 'Which word or image in the passage first catches your attention?',
      leaderNote: 'Keep the opening low-risk and let anyone pass.',
      allowPass: true,
    },
    steps: Object.entries(assignments).map(([id, questionIds]) => ({
      id,
      summary: `This is the short ${id} summary tied to the passage.`,
      questionIds,
    })),
    questions,
    prayerPrompt: 'Ask God to make the hope and warning of this passage truthful in the group.',
  }
}


module.exports = { fixture }
