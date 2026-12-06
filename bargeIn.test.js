// Self-check for the barge-in timing rules in app.js (run: node bargeIn.test.js).
// Simulates mic loud/quiet frames over time and asserts the hard rules:
//   1. Short burst (ack / cough)  -> pause, then resume after silence. NEVER interrupt.
//   2. Sustained speech >= 2.5s   -> interrupt (word gaps do NOT reset the clock).
//   3. Cough now + noise 3s later -> still NO interrupt (not continuous speech).
const assert = require('assert');
const { bargeInTimingAction, BARGE_IN, isLikelyEcho, isStopCommand, stripAgentEcho } = require('./public/app.js');

// Mirrors the burst bookkeeping in startBargeInMonitor's tick().
function simulate(frames) {
  // frames: array of { loud, dt } — dt is ms since the previous frame.
  let burstStart = 0;
  let lastLoudAt = 0;
  let now = 0;
  let paused = false;
  const actions = [];

  for (const { loud, dt } of frames) {
    now += dt;
    const prevLoudAt = lastLoudAt;

    if (loud) {
      if (!burstStart || now - prevLoudAt > BARGE_IN.gapToleranceMs) burstStart = now;
      lastLoudAt = now;
      // The caller pauses on the first sustained loud frames (frame-count gate);
      // for the timing test we model it as: pause happens on the 1st loud frame.
      if (!paused) paused = true;
    } else if (burstStart && now - prevLoudAt > BARGE_IN.gapToleranceMs) {
      burstStart = 0;
    }

    const action = bargeInTimingAction({
      loud,
      paused,
      now,
      lastLoudAt,
      burstStart,
      cfg: BARGE_IN,
    });

    if (action === 'interrupt') {
      actions.push('interrupt');
      paused = false;
      burstStart = 0;
    } else if (action === 'resume') {
      actions.push('resume');
      paused = false;
    }
  }
  return actions;
}

// 1. Short ack "okay" (~600ms of speech), then quiet. Must resume, never interrupt.
{
  const frames = [];
  for (let i = 0; i < 12; i++) frames.push({ loud: true, dt: 50 }); // 600ms speech
  for (let i = 0; i < 60; i++) frames.push({ loud: false, dt: 50 }); // 3s silence
  const actions = simulate(frames);
  assert.deepStrictEqual(actions, ['resume'], `ack case got: ${actions}`);
  console.log('✓ ack: pause → resume after silence, no interrupt');
}

// 2. Sustained speech with natural word gaps for 3s total → must interrupt.
{
  const frames = [];
  for (let i = 0; i < 6; i++) {
    for (let j = 0; j < 6; j++) frames.push({ loud: true, dt: 50 });
    for (let j = 0; j < 4; j++) frames.push({ loud: false, dt: 50 });
  }
  const actions = simulate(frames);
  assert.ok(actions.includes('interrupt'), `sustained case got: ${actions}`);
  assert.ok(!actions.includes('resume'), `sustained case must not resume: ${actions}`);
  console.log('✓ sustained speech: interrupts (word gaps tolerated), never resumes');
}

// 3. Cough at t=0, silence, another cough 3s later → must NOT interrupt.
{
  const frames = [{ loud: true, dt: 0 }]; // cough
  for (let i = 0; i < 59; i++) frames.push({ loud: false, dt: 50 }); // ~3s quiet
  frames.push({ loud: true, dt: 50 }); // second cough ~3s later
  for (let i = 0; i < 50; i++) frames.push({ loud: false, dt: 50 });
  const actions = simulate(frames);
  assert.ok(!actions.includes('interrupt'), `cough case must not interrupt: ${actions}`);
  console.log('✓ isolated coughs never escalate to interrupt');
}

// 4. Long gap inside an utterance breaks the burst (user actually stopped).
{
  const frames = [];
  for (let i = 0; i < 12; i++) frames.push({ loud: true, dt: 50 }); // 600ms
  frames.push({ loud: false, dt: 900 }); // 900ms gap > tolerance → new burst
  for (let i = 0; i < 12; i++) frames.push({ loud: true, dt: 50 }); // 600ms more
  for (let i = 0; i < 80; i++) frames.push({ loud: false, dt: 50 });
  const actions = simulate(frames);
  assert.ok(!actions.includes('interrupt'), `two short bursts got: ${actions}`);
  console.log('✓ two short bursts separated by a real gap do not interrupt');
}

// 5. Config sanity: thresholds ordered so both rules can fire.
assert.ok(BARGE_IN.gapToleranceMs < BARGE_IN.interruptAfterMs);
assert.ok(BARGE_IN.resumeQuietMs < BARGE_IN.silentResumeMs);
console.log('✓ config thresholds sane');

// 6. Echo detection catches agent's own sentences (exact & partial) without blocking real user queries.
{
  const now = 100000;
  const recent = [
    {
      text: 'Of course. Since I had already finished that point, there is nothing further to continue.',
      norm: 'of course since i had already finished that point there is nothing further to continue',
      at: now - 1500,
    },
    {
      text: 'As I was saying, it generates responses by predicting which words come next.',
      norm: 'as i was saying it generates responses by predicting which words come next',
      at: now - 500,
    },
  ];
  assert.strictEqual(
    isLikelyEcho('Of course since I had already finished that point there is nothing further to continue', recent, now),
    true
  );
  assert.strictEqual(
    isLikelyEcho('As I was saying it generates responses by predicting which words', recent, now),
    true
  );
  assert.strictEqual(isLikelyEcho('What is the capital of France?', recent, now), false);
  assert.strictEqual(isLikelyEcho('you can stop now', recent, now), false);
  assert.strictEqual(isLikelyEcho('okay', recent, now), false);
  console.log('✓ echo detection filters agent speech without blocking user questions or stop commands');
}

// 7. Stop commands are recognized cleanly.
{
  assert.strictEqual(isStopCommand('you can stop now'), true);
  assert.strictEqual(isStopCommand('Stop.'), true);
  assert.strictEqual(isStopCommand('please stop'), true);
  assert.strictEqual(isStopCommand('tell me more about AI'), false);
  console.log('✓ stop commands recognized');
}

// 8. Merged agent speech + user interruption is cleanly stripped without losing user's question.
{
  const now = 200000;
  const recent = [
    {
      text: 'Once upon a time, there was a helpful computer program called ChatGPT.',
      norm: 'once upon a time there was a helpful computer program called chatgpt',
      at: now - 2500,
    },
    {
      text: 'It had learned from many books and examples of language, so people could ask it questions.',
      norm: 'it had learned from many books and examples of language so people could ask it questions',
      at: now - 1000,
    },
  ];

  // Real transcript artifact from user report: stray syllable + split "chat gpt" + agent sentence
  const pureArtifact = stripAgentEcho("I'll chat gpt it had learned from many books", recent, now);
  assert.strictEqual(pureArtifact.isEcho, true);

  // Merged agent tail + real user interruption
  const merged = stripAgentEcho('it had learned from many books okay what is Claude then', recent, now);
  assert.strictEqual(merged.isEcho, false);
  assert.strictEqual(merged.cleaned, 'okay what is Claude then');

  // Merged user interruption + agent tail at end
  const mergedEnd = stripAgentEcho('what is Claude it had learned from many books', recent, now);
  assert.strictEqual(mergedEnd.isEcho, false);
  assert.strictEqual(mergedEnd.cleaned, 'what is Claude');

  // Legitimate user question mentioning ChatGPT and books is NOT stripped
  const realQuestion = stripAgentEcho('How does ChatGPT learn from books?', recent, now);
  assert.strictEqual(realQuestion.isEcho, false);
  assert.strictEqual(realQuestion.cleaned, 'How does ChatGPT learn from books?');

  // Garbled STT echo from user's Goa transcript ("mandova River with going" vs "Mandovi River, with Goan...")
  const goaRecent = [
    {
      text: 'Try a sunset dinner cruise on the Mandovi River, with Goan cuisine, live music, and views of Panaji at night.',
      norm: 'try a sunset dinner cruise on the mandovi river with goan cuisine live music and views of panaji at night',
      at: now - 1000,
    },
  ];
  assert.strictEqual(isLikelyEcho('mandova River with going', goaRecent, now), true);
  assert.strictEqual(isLikelyEcho('Tell me more about Goan cuisine', goaRecent, now), false);

  console.log('✓ merged agent speech stripped cleanly while preserving user interruptions');
}

console.log('\nAll barge-in timing & echo checks passed.');
