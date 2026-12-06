// ============================================================
// Voice Agent — frontend
// Same state machine as the prototype (barge-in, acknowledgments,
// echo guard, heard-based deferral). The OpenAI key stays server-side:
// LLM + TTS go through the /api/* serverless proxies with token quota tracking.
// ============================================================

const state = {
  currentAudioObj: null,         // the audio element currently playing
  pendingClips: {},              // seq -> TTS blob (filled out of order)
  failedClips: new Set(),        // seqs whose TTS request failed/aborted
  nextToPlay: 0,                 // ordering cursor
  isPlaying: false,              // single-flight drain lock
  playbackSession: 0,            // bumped on interrupt; kills stale async work
  tentativePause: false,         // agent paused on a user sound, awaiting verdict
  sentenceTexts: {},             // seq -> sentence text of the current response
  playedUpTo: -1,                // highest seq fully played back ("heard frontier")
  responseFullyGenerated: true,  // LLM stream done → drainQueue may skip gaps
  lastLoudAt: 0,                 // last mic-loud frame timestamp
  pendingDeferred: '',           // interrupted point the agent still owes the user
  lastUserPrompt: '',            // user prompt that started the current response
  recentSpoken: [],              // rolling window of recent agent sentences for echo detection
  playbackStartedAt: 0,          // timestamp when current clip started playing
  lastPlaybackEndedAt: 0,        // timestamp when playback last ended
};

const BARGE_IN = {
  rmsThreshold: 0.09,     // mic level considered "loud" (filtered against ambient/speaker bleed)
  consecutiveFrames: 6,   // ~100ms of sustained loudness = a real sound → pause
  interruptAfterMs: 2500, // continuous speech past this = real interruption
  gapToleranceMs: 600,    // word gaps don't reset the burst clock
  silentResumeMs: 3000,   // while paused: hold and listen until user is quiet
  resumeQuietMs: 400,     // never resume until mic has been quiet this long
};

// ---------------- UI helpers & Auth State ----------------
const isBrowser = typeof window !== 'undefined';
let authToken = isBrowser ? localStorage.getItem('va_token') : null;
let currentUserId = null;
let tokensUsed = 0;
let maxTokens = 20000;

const micBtn = isBrowser ? document.getElementById('micBtn') : null;
const micBtnLabel = isBrowser ? document.getElementById('micBtnLabel') : null;
const micIconTalk = isBrowser ? document.getElementById('micIconTalk') : null;
const micIconStop = isBrowser ? document.getElementById('micIconStop') : null;
const voiceOrb = isBrowser ? document.getElementById('voiceOrb') : null;
const statusEl = isBrowser ? document.getElementById('status') : null;

// Auth & Quota Elements
const authBar = isBrowser ? document.getElementById('authBar') : null;
const userNameEl = isBrowser ? document.getElementById('userName') : null;
const tokensRemainingEl = isBrowser ? document.getElementById('tokensRemaining') : null;
const quotaProgressEl = isBrowser ? document.getElementById('quotaProgress') : null;
const logoutBtn = isBrowser ? document.getElementById('logoutBtn') : null;

const authModal = isBrowser ? document.getElementById('authModal') : null;
const loginForm = isBrowser ? document.getElementById('loginForm') : null;
const accessKeyInput = isBrowser ? document.getElementById('accessKeyInput') : null;
const loginError = isBrowser ? document.getElementById('loginError') : null;

const quotaModal = isBrowser ? document.getElementById('quotaModal') : null;
const switchKeyBtn = isBrowser ? document.getElementById('switchKeyBtn') : null;

const speakerSafeBtn = isBrowser ? document.getElementById('speakerSafeBtn') : null;
const speakerSafeLabel = isBrowser ? document.getElementById('speakerSafeLabel') : null;

let speakerSafeMode = isBrowser ? localStorage.getItem('va_speaker_safe') === '1' : false;

function setStatus(text) {
  if (statusEl) statusEl.textContent = text;
}

function setOrbState(mode = 'ready') {
  if (!voiceOrb) return;
  voiceOrb.classList.remove('is-ready', 'is-listening', 'is-speaking', 'is-paused');
  voiceOrb.classList.add(`is-${mode}`);
}

function setMicButtonActive(active) {
  if (micBtn) {
    micBtn.classList.toggle('is-stop', active);
    micBtn.setAttribute('aria-label', active ? 'Stop listening' : 'Start talking');
  }
  if (micBtnLabel) micBtnLabel.textContent = active ? 'Stop' : 'Talk';
  if (micIconTalk) micIconTalk.style.display = active ? 'none' : '';
  if (micIconStop) micIconStop.style.display = active ? '' : 'none';
}

function syncSpeakerSafeButton() {
  if (speakerSafeBtn) {
    speakerSafeBtn.classList.toggle('is-active', speakerSafeMode);
    speakerSafeBtn.setAttribute('aria-pressed', speakerSafeMode ? 'true' : 'false');
  }
  if (speakerSafeLabel) {
    speakerSafeLabel.textContent = speakerSafeMode ? 'Speaker Mode: On' : 'Barge-in: On';
  }
}

function addMessage(_role, _text) {
  // Speech-to-speech mode: no transcript text is rendered in the UI.
}

function addEvent(_text) {
  // Speech-to-speech mode: events stay in console logs only.
}

// ---------------- Quota & Modal Management ----------------
function updateQuotaUI(used, max) {
  tokensUsed = typeof used === 'number' ? used : tokensUsed;
  maxTokens = typeof max === 'number' ? max : maxTokens;

  const remaining = Math.max(0, maxTokens - tokensUsed);
  if (tokensRemainingEl) {
    tokensRemainingEl.textContent = remaining.toLocaleString();
  }

  const pct = Math.max(0, Math.min(100, (remaining / maxTokens) * 100));
  if (quotaProgressEl) {
    quotaProgressEl.style.width = `${pct}%`;
    if (pct <= 10) {
      quotaProgressEl.style.backgroundColor = '#ef4444'; // Red
    } else if (pct <= 25) {
      quotaProgressEl.style.backgroundColor = '#f59e0b'; // Amber
    } else {
      quotaProgressEl.style.backgroundColor = '#10b981'; // Green
    }
  }

  if (remaining === 0) {
    showQuotaModal();
  }
}

function showAuthModal() {
  if (authModal) {
    authModal.style.display = 'flex';
    if (accessKeyInput) accessKeyInput.focus();
  }
}

function hideAuthModal() {
  if (authModal) authModal.style.display = 'none';
  if (loginError) loginError.style.display = 'none';
}

function showQuotaModal() {
  stopAgent();
  if (quotaModal) quotaModal.style.display = 'flex';
  setStatus('Token quota exhausted (20,000 / 20,000)');
}

function hideQuotaModal() {
  if (quotaModal) quotaModal.style.display = 'none';
}

async function verifyAuthSession() {
  if (!authToken) {
    showAuthModal();
    return false;
  }
  try {
    const res = await fetch('/api/auth/me', {
      headers: { Authorization: `Bearer ${authToken}` },
    });
    if (!res.ok) {
      localStorage.removeItem('va_token');
      authToken = null;
      showAuthModal();
      return false;
    }
    const data = await res.json();
    currentUserId = data.user;
    if (userNameEl) userNameEl.textContent = currentUserId;
    if (authBar) authBar.style.display = 'flex';
    updateQuotaUI(data.tokensUsed, data.maxTokens);
    hideAuthModal();
    return true;
  } catch (err) {
    console.warn('Auth check warning:', err);
    return false;
  }
}

// ---------------- acknowledgments (back-channels) ----------------
const PRIORITY_ACK_PHRASES = new Set([
  'okay', 'ok', 'okay okay', 'ok ok', 'got it', 'gotcha', 'right', 'uh huh',
  'mm hm', 'mhm', 'hm', 'hmm', 'yeah', 'yes', 'sure', 'understood', 'i see',
  'makes sense', 'thanks', 'thank you', 'no problem', 'alright', 'all right',
  'nice', 'great',
]);

// Very short utterances (<= 3 words) where EVERY word is a filler/ack word.
const ACK_MAX_WORDS = 3;
const ACK_WORDS = new Set([
  'hmm', 'hm', 'mhm', 'mm', 'uh', 'um', 'ok', 'okay', 'k', 'ya', 'yeah', 'yea',
  'yes', 'yep', 'right', 'got', 'it', 'gotcha', 'sure', 'thanks', 'thank',
  'you', 'thx', 'no', 'problem', 'uhhuh', 'aha', 'ah', 'oh',
]);

function normalizeText(text = '') {
  return text.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

const STOP_PHRASES = new Set([
  'stop', 'stop talking', 'stop speaking', 'you can stop', 'you can stop now',
  'please stop', 'stop now', 'be quiet', 'quiet', 'shut up', 'cancel',
  'never mind', 'nevermind', 'thats enough', 'that is enough', 'enough',
]);

function isStopCommand(text = '') {
  return STOP_PHRASES.has(normalizeText(text));
}

const ECHO_WINDOW_MS = 18000;

function recordAgentSpoken(text = '', now = Date.now()) {
  const norm = normalizeText(text);
  if (!norm) return;
  const existing = state.recentSpoken.find((item) => item.norm === norm);
  if (existing) {
    existing.at = now;
  } else {
    state.recentSpoken.push({ text, norm, at: now });
  }
  const cutoff = now - ECHO_WINDOW_MS;
  state.recentSpoken = state.recentSpoken.filter((item) => item.at >= cutoff).slice(-20);
}

const SINGLE_WORD_ALLOWLIST = new Set([
  'why', 'what', 'how', 'who', 'when', 'where', 'which',
  'wait', 'hold', 'repeat', 'explain', 'elaborate', 'clarify',
  'hey', 'hello', 'hi', 'no', 'yes',
]);

function stripAgentEcho(transcript = '', recentSpoken = state.recentSpoken, now = Date.now()) {
  const origTokens = transcript.trim().split(/\s+/).filter(Boolean);
  if (!origTokens.length) return { isEcho: true, cleaned: '', strippedCount: 0 };

  const recent = recentSpoken.filter((item) => now - item.at <= ECHO_WINDOW_MS);
  if (!recent.length) return { isEcho: false, cleaned: transcript.trim(), strippedCount: 0 };

  const agentCompact = recent.map((r) => r.norm.replace(/\s+/g, '')).join('');
  if (!agentCompact) return { isEcho: false, cleaned: transcript.trim(), strippedCount: 0 };

  const tCompact = origTokens.map((t) => t.toLowerCase().replace(/[^a-z0-9]/g, ''));
  const kept = [];
  let strippedCount = 0;
  let i = 0;

  while (i < origTokens.length) {
    let bestJ = -1;
    for (let j = origTokens.length; j > i; j--) {
      const tokenCount = j - i;
      const atBoundary = i === 0 || j === origTokens.length;
      if (tokenCount < 3 || (!atBoundary && tokenCount < 4)) continue;

      const span = tCompact.slice(i, j).join('');
      if (span.length < 14) continue;

      if (agentCompact.includes(span)) {
        bestJ = j;
        break;
      }
    }

    if (bestJ !== -1) {
      strippedCount += bestJ - i;
      i = bestJ;
    } else {
      kept.push(origTokens[i]);
      i += 1;
    }
  }

  if (strippedCount === 0) {
    return { isEcho: false, cleaned: transcript.trim(), strippedCount: 0 };
  }

  const cleaned = kept.join(' ').trim();
  if (!cleaned) {
    return { isEcho: true, cleaned: '', strippedCount };
  }

  if (kept.length === 1) {
    const singleNorm = normalizeText(cleaned);
    if (!isAcknowledgment(cleaned) && !isStopCommand(cleaned) && !SINGLE_WORD_ALLOWLIST.has(singleNorm)) {
      return { isEcho: true, cleaned: '', strippedCount };
    }
  }

  return { isEcho: false, cleaned, strippedCount };
}

function editDistance(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  const dp = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j];
      dp[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[j], dp[j - 1]);
      prev = tmp;
    }
  }
  return dp[b.length];
}

function fuzzyWordMatches(word, refWords) {
  if (refWords.includes(word)) return true;
  if (word.length < 4) return false;
  for (const rw of refWords) {
    if (rw.length < 4) continue;
    if (Math.abs(word.length - rw.length) > 2) continue;
    const dist = editDistance(word, rw);
    const maxDist = Math.max(word.length, rw.length) >= 7 ? 2 : 1;
    if (dist <= maxDist) return true;
    if (dist === 2 && word.slice(0, 2) === rw.slice(0, 2)) return true;
  }
  return false;
}

function isLikelyEcho(transcript = '', recentSpoken = state.recentSpoken, now = Date.now()) {
  const norm = normalizeText(transcript);
  if (!norm || isStopCommand(norm)) return false;

  const tWords = norm.split(' ').filter(Boolean);
  if (tWords.length < 3 && norm.length < 14) return false;

  const recent = recentSpoken.filter((item) => now - item.at <= ECHO_WINDOW_MS);
  if (!recent.length) return false;

  const compactTranscript = norm.replace(/\s+/g, '');
  const compactCombined = recent.map((r) => r.norm.replace(/\s+/g, '')).join('');
  if (compactCombined.includes(compactTranscript) && compactTranscript.length >= 12) return true;

  for (let idx = 0; idx < recent.length; idx++) {
    const item = recent[idx];
    if (item.norm.includes(norm) || (norm.includes(item.norm) && item.norm.length >= 12)) {
      return true;
    }
    const windowText = idx + 1 < recent.length ? `${item.norm} ${recent[idx + 1].norm}` : item.norm;
    const rWords = windowText.split(' ').filter(Boolean);
    let overlap = 0;
    let contentMatches = 0;
    for (const w of tWords) {
      if (fuzzyWordMatches(w, rWords)) {
        overlap++;
        if (w.length >= 4) contentMatches++;
      }
    }
    if (overlap / tWords.length >= 0.7 && contentMatches >= 1) {
      return true;
    }
  }

  return false;
}

function isAcknowledgment(text = '') {
  const t = normalizeText(text);
  if (!t) return true;

  if (PRIORITY_ACK_PHRASES.has(t)) return true;

  const words = t.split(' ');
  if (words.length <= ACK_MAX_WORDS) {
    return words.every((w) => ACK_WORDS.has(w));
  }
  return false;
}

// ---------------- LLM (streaming through the serverless proxy) ----------------
async function* llmStreaming(userText = '', interruptedContext = '', mode = 'answer') {
  let response;
  try {
    response = await fetch('/api/llm', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
      },
      body: JSON.stringify({ userText, interruptedContext, mode }),
    });
  } catch (err) {
    addEvent('⚠️ Could not reach the LLM');
    return;
  }

  if (response.status === 401) {
    addEvent('⚠️ Session expired — please sign in with an access key');
    showAuthModal();
    return;
  }

  if (response.status === 403) {
    addEvent('⛔ Token quota reached (20,000 / 20,000 used)');
    showQuotaModal();
    return;
  }

  if (!response.ok || !response.body) {
    addEvent(`⚠️ LLM error (${response.status})`);
    return;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let textContent = '';
  let sentenceBuffer = '';

  function takeSentences(text) {
    const sentences = [];
    let rest = text;

    while (true) {
      const end = rest.search(/[.?!]/);
      if (end === -1) break;
      const sentence = rest.slice(0, end + 1).trim();
      rest = rest.slice(end + 1);
      if (sentence) sentences.push(sentence);
    }

    return { sentences, rest };
  }

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    const events = buffer.split('\n\n');
    buffer = events.pop() ?? '';

    for (const event of events) {
      // Check for token usage update event
      if (event.includes('event: token_usage')) {
        const dataLine = event
          .split('\n')
          .find((line) => line.startsWith('data: '));
        if (dataLine) {
          try {
            const usageInfo = JSON.parse(dataLine.slice(6));
            if (usageInfo.tokensUsed !== undefined) {
              updateQuotaUI(usageInfo.tokensUsed, usageInfo.maxTokens);
              if (usageInfo.token) {
                authToken = usageInfo.token;
                localStorage.setItem('va_token', usageInfo.token);
              }
            }
          } catch {}
        }
        continue;
      }

      const payload = event
        .split('\n')
        .filter((line) => line.startsWith('data: '))
        .map((line) => line.slice(6))
        .join('\n');

      if (!payload || payload === '[DONE]') continue;

      try {
        const parsed = JSON.parse(payload);

        if (parsed.type === 'response.output_text.delta') {
          textContent += parsed.delta;
          sentenceBuffer += parsed.delta;

          const { sentences, rest } = takeSentences(sentenceBuffer);
          sentenceBuffer = rest;

          for (const sentence of sentences) {
            yield { textContent, isFinal: false, delta: sentence };
          }
        }

        if (parsed.type === 'response.output_text.done') {
          textContent = parsed.text ?? textContent;
        }
      } catch {}
    }
  }

  const leftover = sentenceBuffer.trim();
  if (leftover) {
    yield { textContent, isFinal: true, delta: leftover };
  }
}

// ---------------- TTS (through the serverless proxy) ----------------
let activeTtsRequests = 0;
const MAX_CONCURRENT_TTS = 2;

async function speak(text = '', seq = 0) {
  const session = state.playbackSession;
  state.sentenceTexts[seq] = text;
  recordAgentSpoken(text);

  // Wait for a free TTS slot (concurrency limiter).
  while (activeTtsRequests >= MAX_CONCURRENT_TTS) {
    if (session !== state.playbackSession) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  if (session !== state.playbackSession) return;
  activeTtsRequests++;

  let response = null;
  let succeeded = false;
  try {
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        response = await fetch('/api/tts', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
          },
          body: JSON.stringify({ text }),
        });
      } catch (err) {
        console.warn('🔇 TTS request failed for seq', seq, err);
        return;
      }
      if (response.ok) break;
      if (response.status === 401) {
        showAuthModal();
        return;
      }
      if (response.status === 403) {
        showQuotaModal();
        return;
      }
      if (response.status === 429) {
        const backoff = 1000 * Math.pow(2, attempt);
        console.log(`🔇 TTS 429 on seq ${seq}, backing off ${backoff}ms (attempt ${attempt + 1})`);
        await new Promise((r) => setTimeout(r, backoff));
        continue;
      }
      break;
    }

    if (!response || !response.ok) {
      console.warn('🔇 TTS rejected for seq', seq, response && response.status);
      return;
    }

    // Read updated tokens from headers if present
    const updatedTokens = response.headers.get('X-Tokens-Used');
    const updatedToken = response.headers.get('X-New-Token');
    if (updatedTokens !== null) {
      updateQuotaUI(Number(updatedTokens), maxTokens);
    }
    if (updatedToken) {
      authToken = updatedToken;
      localStorage.setItem('va_token', updatedToken);
    }

    let audioBlob;
    try {
      audioBlob = await response.blob();
    } catch (err) {
      console.warn('🔇 TTS blob failed for seq', seq, err);
      return;
    }

    if (session !== state.playbackSession) return;

    succeeded = true;
    state.pendingClips[seq] = audioBlob;
    drainQueue(session);
  } finally {
    activeTtsRequests--;
    if (!succeeded && session === state.playbackSession) {
      state.failedClips.add(seq);
      drainQueue(session);
    }
  }
}

async function drainQueue(session) {
  if (state.isPlaying) return;
  state.isPlaying = true;

  try {
    while (session === state.playbackSession) {
      if (Object.prototype.hasOwnProperty.call(state.pendingClips, state.nextToPlay)) {
        const seq = state.nextToPlay;
        const audioBlob = state.pendingClips[seq];
        delete state.pendingClips[seq];
        state.nextToPlay += 1;

        if (state.sentenceTexts[seq]) {
          recordAgentSpoken(state.sentenceTexts[seq]);
        }
        state.playbackStartedAt = Date.now();
        setOrbState('speaking');
        setStatus('Agent speaking');
        const audioUrl = URL.createObjectURL(audioBlob);
        const audio = new Audio(audioUrl);

        try {
          await new Promise((resolve, reject) => {
            const clearCurrent = () => {
              if (state.currentAudioObj?.audio === audio) {
                state.currentAudioObj = null;
              }
              state.lastPlaybackEndedAt = Date.now();
              URL.revokeObjectURL(audioUrl);
            };

            state.currentAudioObj = { audio, audioUrl, resolve, reject };

            audio.onended = () => {
              clearCurrent();
              resolve();
            };
            audio.onerror = () => {
              clearCurrent();
              reject(audio.error ?? new Error('Audio playback failed'));
            };
            audio.play().catch(reject);
          });
          state.playedUpTo = seq;
        } catch (err) {
          console.warn('🔇 Clip playback failed for seq', seq, err);
        }
      } else if (state.failedClips.has(state.nextToPlay) || (state.responseFullyGenerated && activeTtsRequests === 0)) {
        const remaining = Object.keys(state.pendingClips)
          .map(Number)
          .sort((a, b) => a - b);
        if (!remaining.length) break;
        console.log('⏭ Skipping failed clip seq', state.nextToPlay, '→', remaining[0]);
        state.nextToPlay = remaining[0];
      } else {
        break;
      }
    }
  } finally {
    state.isPlaying = false;
    if (
      session === state.playbackSession &&
      state.responseFullyGenerated &&
      activeTtsRequests === 0 &&
      Object.keys(state.pendingClips).length === 0 &&
      !state.currentAudioObj
    ) {
      // Response finished playing naturally — clear interruption state so the next turn starts fresh.
      state.playedUpTo = -1;
      state.sentenceTexts = {};
      state.pendingDeferred = '';
      state.lastPlaybackEndedAt = Date.now();
      lastBargeInAt = 0;
      if (running) {
        setOrbState('listening');
        setStatus('Listening');
      } else {
        setOrbState('ready');
        setStatus('Ready');
      }
    }
  }
}

function interruptPlayback() {
  state.playbackSession += 1;
  state.tentativePause = false;
  state.lastPlaybackEndedAt = Date.now();

  if (state.currentAudioObj) {
    const { audio, audioUrl, resolve } = state.currentAudioObj;
    audio.onended = null;
    audio.onerror = null;
    audio.pause();
    audio.src = '';
    URL.revokeObjectURL(audioUrl);
    state.currentAudioObj = null;
    resolve?.();
  }

  state.pendingClips = {};
  state.failedClips = new Set();
  state.nextToPlay = 0;
}

let lastBargeInAt = 0;
const BARGE_IN_ECHO_GRACE_MS = 2000;
const PLAYBACK_SETTLE_MS = 350;

function pauseForBargeIn() {
  if (speakerSafeMode || state.tentativePause || !state.currentAudioObj) return;
  state.tentativePause = true;
  lastBargeInAt = Date.now();
  state.currentAudioObj.audio.pause();
  setOrbState('paused');
  setStatus('Paused');
}

function resumeForAcknowledgment() {
  if (!state.tentativePause) return;
  if (Date.now() - state.lastLoudAt < BARGE_IN.resumeQuietMs) {
    console.log('⏳ Holding pause — user is still speaking');
    return;
  }
  state.tentativePause = false;
  lastBargeInAt = 0;
  state.playbackStartedAt = Date.now();
  setOrbState('speaking');
  setStatus('Agent speaking');
  if (state.currentAudioObj) {
    state.currentAudioObj.audio.play().catch(() => {});
  }
}

// Pure timing rules (unit-tested in bargeIn.test.js).
function bargeInTimingAction({ loud, paused, now, lastLoudAt, burstStart, cfg }) {
  if (loud) {
    const burstActive = burstStart > 0 && now - lastLoudAt <= cfg.gapToleranceMs;
    const start = burstActive ? burstStart : now;
    if (paused && now - start >= cfg.interruptAfterMs) return 'interrupt';
    return 'none';
  }
  if (paused && now - lastLoudAt >= cfg.silentResumeMs) return 'resume';
  return 'none';
}

function isAgentSpeaking() {
  return (
    Boolean(state.currentAudioObj) ||
    state.isPlaying ||
    Object.keys(state.pendingClips).length > 0
  );
}

function getMicRms(analyser, samples) {
  analyser.getByteTimeDomainData(samples);

  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    const normalized = (samples[i] - 128) / 128;
    sum += normalized * normalized;
  }

  return Math.sqrt(sum / samples.length);
}

// ---------------- barge-in monitor ----------------
let monitorActive = false;
let bargeStream = null;
let bargeAudioCtx = null;

function stopBargeInMonitor() {
  monitorActive = false;
  stopWhisperUtterance(true);
  try { bargeAudioCtx?.close(); } catch {}
  bargeAudioCtx = null;
  try { bargeStream?.getTracks().forEach((t) => t.stop()); } catch {}
  bargeStream = null;
}

async function startBargeInMonitor() {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  });

  bargeStream = stream;
  const audioContext = new AudioContext();
  bargeAudioCtx = audioContext;
  const source = audioContext.createMediaStreamSource(stream);
  const analyser = audioContext.createAnalyser();
  analyser.fftSize = 2048;
  analyser.smoothingTimeConstant = 0.3;
  source.connect(analyser);

  if (audioContext.state === 'suspended') {
    await audioContext.resume();
  }

  const samples = new Uint8Array(analyser.fftSize);
  let loudFrames = 0;
  let burstStart = 0;
  let lastTickAt = Date.now();

  function tick() {
    if (!monitorActive) return;

    const now = Date.now();
    const dt = Math.min(100, Math.max(0, now - lastTickAt));
    lastTickAt = now;
    const rms = getMicRms(analyser, samples);
    const loudEnough = rms >= BARGE_IN.rmsThreshold;
    const prevLoudAt = state.lastLoudAt;

    if (loudEnough) {
      if (speakerSafeMode && isAgentSpeaking()) {
        loudFrames = 0;
        burstStart = 0;
        stopWhisperUtterance(true);
        requestAnimationFrame(tick);
        return;
      }

      if (!burstStart || now - prevLoudAt > BARGE_IN.gapToleranceMs) burstStart = now;
      state.lastLoudAt = now;

      const settled = now - state.playbackStartedAt >= PLAYBACK_SETTLE_MS;
      if (!state.tentativePause && isAgentSpeaking() && settled) {
        loudFrames += 1;
        if (loudFrames >= BARGE_IN.consecutiveFrames) {
          console.log('⏸ Barge-in from mic level', rms.toFixed(3));
          pauseForBargeIn();
          loudFrames = 0;
        }
      }

      if (
        bargeInTimingAction({
          loud: true,
          paused: state.tentativePause,
          now,
          lastLoudAt: state.lastLoudAt,
          burstStart,
          cfg: BARGE_IN,
        }) === 'interrupt'
      ) {
        console.log('🛑 Long interruption — clearing agent');
        addEvent('🛑 Interrupted — clearing my queue');
        interruptPlayback();
        burstStart = 0;
      }
    } else {
      loudFrames = 0;
      if (burstStart && now - prevLoudAt > BARGE_IN.gapToleranceMs) burstStart = 0;

      if (
        !whisperRecorder &&
        !whisperUploading &&
        bargeInTimingAction({
          loud: false,
          paused: state.tentativePause,
          now,
          lastLoudAt: state.lastLoudAt,
          burstStart,
          cfg: BARGE_IN,
        }) === 'resume'
      ) {
        console.log('▶ Resuming (no result after silence)');
        resumeForAcknowledgment();
      }
    }

    if (sttMode === 'whisper' && running) {
      tickWhisperVad(rms, now, dt);
    }

    requestAnimationFrame(tick);
  }

  monitorActive = true;
  requestAnimationFrame(tick);
}

// ---------------- speech recognition + turn handling ----------------
let recognition = null;
let running = false;
let lastRecognitionActivity = Date.now();
let recognitionWatchdog = null;
let recognitionRestartPending = false;
let consecutiveDeadRestarts = 0; // resultless restarts → engine went deaf (Chrome bug)
let rebuildsSinceResult = 0;     // fresh engines built since the last successful transcript
let sttMode = 'webspeech';       // 'webspeech' | 'whisper' (auto-fallback for Brave/Safari/Firefox)
let consecutiveNetworkErrors = 0;

// Whisper STT fallback (for browsers where Web Speech API is blocked/missing)
const WHISPER_VAD_START = 0.035;
const WHISPER_VAD_KEEP = 0.025;
const WHISPER_SILENCE_MS = 850;
const WHISPER_MAX_MS = 15000;
const WHISPER_MIN_MS = 450;
const WHISPER_MIN_LOUD_MS = 160;
const WHISPER_MIN_BYTES = 1500;

let whisperRecorder = null;
let whisperChunks = [];
let whisperStartedAt = 0;
let whisperLastVoiceAt = 0;
let whisperActiveLoudMs = 0;
let whisperBargeInActive = false;
let whisperUploading = false;

function maybeResumeAfterWhisper() {
  if (state.tentativePause && !whisperRecorder && !whisperUploading) {
    if (Date.now() - state.lastLoudAt >= BARGE_IN.resumeQuietMs) {
      resumeForAcknowledgment();
    }
  }
}

function getSupportedRecorderMime() {
  if (typeof MediaRecorder === 'undefined') return '';
  const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
  for (const type of candidates) {
    if (MediaRecorder.isTypeSupported(type)) return type;
  }
  return '';
}

function startWhisperUtterance(now) {
  if (whisperRecorder || whisperUploading || !bargeStream || typeof MediaRecorder === 'undefined') return;

  const mimeType = getSupportedRecorderMime();
  let rec;
  try {
    rec = mimeType ? new MediaRecorder(bargeStream, { mimeType }) : new MediaRecorder(bargeStream);
  } catch (err) {
    console.warn('⚠️ MediaRecorder init failed:', err);
    return;
  }

  whisperChunks = [];
  whisperStartedAt = now;
  whisperLastVoiceAt = now;
  whisperActiveLoudMs = 0;
  whisperBargeInActive = state.tentativePause || lastBargeInAt > 0;
  whisperRecorder = rec;

  rec.ondataavailable = (e) => {
    if (e.data && e.data.size > 0) whisperChunks.push(e.data);
  };

  rec.start(200);
}

function stopWhisperUtterance(discard = false) {
  const rec = whisperRecorder;
  if (!rec) return;
  whisperRecorder = null;

  const durationMs = Date.now() - whisperStartedAt;
  const activeLoudMs = whisperActiveLoudMs;
  const fromBargeIn = whisperBargeInActive || state.tentativePause || lastBargeInAt > 0;
  whisperBargeInActive = false;

  rec.onstop = async () => {
    const chunks = whisperChunks;
    whisperChunks = [];
    if (discard || !running) {
      maybeResumeAfterWhisper();
      return;
    }
    if (durationMs < WHISPER_MIN_MS || activeLoudMs < WHISPER_MIN_LOUD_MS) {
      maybeResumeAfterWhisper();
      return;
    }

    const blob = new Blob(chunks, { type: rec.mimeType || 'audio/webm' });
    if (blob.size < WHISPER_MIN_BYTES) {
      maybeResumeAfterWhisper();
      return;
    }

    await transcribeWithWhisper(blob, fromBargeIn);
  };

  try {
    if (rec.state !== 'inactive') rec.stop();
  } catch {}
}

async function transcribeWithWhisper(blob, fromBargeIn = false) {
  if (!authToken || !running) return;
  whisperUploading = true;
  let handled = false;
  try {
    const res = await fetch('/api/stt', {
      method: 'POST',
      headers: {
        'Content-Type': blob.type || 'audio/webm',
        Authorization: `Bearer ${authToken}`,
      },
      body: blob,
    });
    if (res.status === 401) {
      showAuthModal();
      return;
    }
    if (res.status === 403) {
      showQuotaModal();
      return;
    }
    if (!res.ok) {
      console.warn('⚠️ Whisper STT error:', res.status);
      return;
    }
    const data = await res.json();
    const raw = (data.text || '').replace(/\[.*?\]|\(.*?\)/g, '').trim();
    if (!raw) return;
    handled = processTranscript(raw, { fromBargeIn });
  } catch (err) {
    console.warn('⚠️ Whisper STT request failed:', err);
  } finally {
    whisperUploading = false;
    if (!handled) {
      maybeResumeAfterWhisper();
    }
  }
}

function tickWhisperVad(rms, now, dt) {
  const recentlyBargedIn = lastBargeInAt > 0 && now - lastBargeInAt < BARGE_IN_ECHO_GRACE_MS;
  const blockedByPlayback =
    (speakerSafeMode && (isAgentSpeaking() || now - state.lastPlaybackEndedAt < 600)) ||
    (isAgentSpeaking() && !state.tentativePause && !recentlyBargedIn);

  if (!whisperRecorder) {
    if (!blockedByPlayback && rms >= WHISPER_VAD_START) {
      startWhisperUtterance(now);
    }
    return;
  }

  if (speakerSafeMode && isAgentSpeaking()) {
    stopWhisperUtterance(true);
    return;
  }

  if (rms >= WHISPER_VAD_KEEP) {
    whisperLastVoiceAt = now;
    whisperActiveLoudMs += dt;
    if (state.tentativePause || lastBargeInAt > 0) {
      whisperBargeInActive = true;
    }
  }

  if (now - whisperLastVoiceAt >= WHISPER_SILENCE_MS || now - whisperStartedAt >= WHISPER_MAX_MS) {
    stopWhisperUtterance(false);
  }
}

function enableWhisperFallback(reason) {
  if (sttMode === 'whisper') return;
  sttMode = 'whisper';
  console.log(`🎙 Switching to Whisper STT fallback (${reason})`);

  recognitionRestartPending = false;
  if (recognitionWatchdog) {
    clearInterval(recognitionWatchdog);
    recognitionWatchdog = null;
  }
  if (recognition) {
    try { recognition.onend = null; } catch {}
    try { recognition.onerror = null; } catch {}
    try { recognition.abort(); } catch {}
    recognition = null;
  }
  if (running && !isAgentSpeaking()) {
    setOrbState('listening');
    setStatus('Listening (Whisper)');
  }
}

function processTranscript(transcript, { fromBargeIn = false } = {}) {
  transcript = (transcript || '').trim();
  if (!transcript) return false;

  console.log('User:', transcript);

  if (speakerSafeMode && (isAgentSpeaking() || Date.now() - state.lastPlaybackEndedAt < 600)) {
    console.log('🔇 Speaker mode: ignoring mic input while speaking:', transcript);
    addEvent('🔇 (ignored during speech)');
    return false;
  }

  const echoCleaned = stripAgentEcho(transcript, state.recentSpoken);
  if (echoCleaned.isEcho) {
    console.log('🔇 Ignoring echo matching agent speech:', transcript);
    addEvent('🔇 (ignored my own voice)');
    return false;
  }

  const cleanTranscript = echoCleaned.cleaned;
  if (echoCleaned.strippedCount > 0) {
    console.log('✂️ Stripped merged agent speech:', transcript, '→', cleanTranscript);
  }

  if (isLikelyEcho(cleanTranscript, state.recentSpoken)) {
    console.log('🔇 Ignoring echo matching agent speech:', cleanTranscript);
    addEvent('🔇 (ignored my own voice)');
    return false;
  }

  const recentlyBargedIn = fromBargeIn || (lastBargeInAt > 0 && Date.now() - lastBargeInAt < BARGE_IN_ECHO_GRACE_MS);
  if (isAgentSpeaking() && !state.tentativePause && !recentlyBargedIn) {
    console.log('🔇 Ignoring likely echo of agent speech:', cleanTranscript);
    addEvent('🔇 (ignored my own voice)');
    return false;
  }

  handleTurn(cleanTranscript);
  return true;
}

function createRecognition() {
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  const rec = new SpeechRecognition();
  rec.continuous = true;
  rec.interimResults = false;
  rec.maxAlternatives = 1;
  rec.lang = 'en-US';

  rec.onresult = function (event) {
    lastRecognitionActivity = Date.now();
    consecutiveDeadRestarts = 0;
    rebuildsSinceResult = 0;
    consecutiveNetworkErrors = 0;
    let transcript = '';
    for (let i = event.resultIndex; i < event.results.length; i++) {
      if (event.results[i].isFinal) {
        transcript += event.results[i][0].transcript;
      }
    }
    processTranscript(transcript);
  };

  rec.onend = function () {
    lastRecognitionActivity = Date.now();
    if (!running || sttMode !== 'webspeech') return;
    if (recognitionRestartPending) return;

    // Chrome bug: a long-lived SpeechRecognition instance can stop yielding
    // results but keep firing onend. Restarting the same deaf instance in a
    // tight loop never recovers — count dead restarts and rebuild the engine.
    consecutiveDeadRestarts += 1;
    const engineDeaf = consecutiveDeadRestarts >= 4;

    // Escalation: if even freshly built engines hear nothing, the mic capture
    // itself is starving the speech service (AudioContext + SpeechRecognition
    // fighting over the mic). Tear down the whole mic stack and re-acquire it.
    if (engineDeaf && rebuildsSinceResult >= 2) {
      recognitionRestartPending = true;
      fullMicRestart('fresh engines still get no results');
      return;
    }

    recognitionRestartPending = true;
    setTimeout(() => {
      recognitionRestartPending = false;
      if (!running || sttMode !== 'webspeech') return;

      if (engineDeaf) {
        consecutiveDeadRestarts = 0;
        rebuildsSinceResult += 1;
        console.log('♻️ Recognition went silent — rebuilding engine');
        addEvent('♻️ Rebuilding listener…');
        try { recognition.abort(); } catch {}
        recognition = createRecognition();
      }

      try {
        recognition.start();
        lastRecognitionActivity = Date.now();
        console.log('🔄 Recognition restarted');
      } catch (err) {
        console.error('❌ Failed to restart recognition:', err);
      }
    }, engineDeaf ? 750 : 250);
  };

  rec.onerror = function (e) {
    lastRecognitionActivity = Date.now();
    console.warn('⚠️ Recognition error:', e.error);
    if (e.error === 'not-allowed') {
      addEvent('⚠️ Speech recognition blocked — allow mic access');
      stopAgent();
      return;
    }
    if (e.error === 'network' || e.error === 'service-not-allowed') {
      consecutiveNetworkErrors += 1;
      if (consecutiveNetworkErrors >= 2 || e.error === 'service-not-allowed') {
        enableWhisperFallback(e.error);
      }
      return;
    }
    // 'no-speech', 'audio-capture', 'aborted' are recoverable — onend restarts us
  };

  // Diagnostics: make Chrome's internal recognition lifecycle visible in the console.
  rec.onstart = () => console.log('🎤 Recognition started');
  rec.onaudiostart = () => console.log('🔊 Recognition audio capture started');
  rec.onspeechstart = () => console.log('🗣️ Recognition hears speech');
  rec.onspeechend = () => console.log('🤫 Recognition speech window ended');

  return rec;
}

// Full teardown + rebuild of the getUserMedia stream, AudioContext and engine.
async function fullMicRestart(reason) {
  console.log('🧊 Full mic-stack restart —', reason);
  addEvent('🧊 Restarting microphone pipeline…');

  try { recognition?.abort(); } catch {}
  recognition = null;
  stopBargeInMonitor();

  await new Promise((r) => setTimeout(r, 900));
  if (!running) {
    recognitionRestartPending = false;
    return;
  }

  try {
    await startBargeInMonitor();
  } catch (err) {
    console.error('❌ Could not re-acquire microphone:', err);
    addEvent('⚠️ Mic lost — tap the mic to restart');
    stopAgent();
    return;
  }

  recognition = createRecognition();
  try {
    recognition.start();
    consecutiveDeadRestarts = 0;
    rebuildsSinceResult = 0;
    lastRecognitionActivity = Date.now();
    console.log('🔄 Recognition restarted (cold)');
  } catch (err) {
    console.error('❌ Cold restart failed:', err);
  } finally {
    recognitionRestartPending = false;
  }
}

// Async part of turn handling
async function handleTurn(transcript) {
  if (!transcript || !transcript.trim()) return;
  transcript = transcript.trim();

  if (!authToken) {
    showAuthModal();
    return;
  }
  if (tokensUsed >= maxTokens) {
    showQuotaModal();
    return;
  }

  addMessage('user', transcript);

  if (isStopCommand(transcript)) {
    console.log('⏹ Stop command — halting playback');
    interruptPlayback();
    state.playedUpTo = -1;
    state.sentenceTexts = {};
    state.pendingDeferred = '';
    state.responseFullyGenerated = true;
    lastBargeInAt = 0;
    setOrbState(running ? 'listening' : 'ready');
    setStatus(running ? 'Listening' : 'Ready');
    return;
  }

  if (isAcknowledgment(transcript)) {
    console.log('🙂 Acknowledgment — agent continues speaking');
    resumeForAcknowledgment();
    return;
  }

  console.log('🗣 Answering:', transcript);
  setOrbState('speaking');
  setStatus('Thinking…');

  const wasSpeaking = isAgentSpeaking() || !state.responseFullyGenerated || state.tentativePause;
  const wasFullyGenerated = state.responseFullyGenerated;
  const playedUpTo = state.playedUpTo;
  const oldSentences = { ...state.sentenceTexts };
  const prevPrompt = state.lastUserPrompt;

  interruptPlayback();

  let interruptedContext = '';
  if (wasSpeaking) {
    const heard = [];
    const unheard = [];
    const seqs = Object.keys(oldSentences).map(Number).sort((a, b) => a - b);
    for (const s of seqs) {
      if (s <= playedUpTo) heard.push(oldSentences[s]);
      else unheard.push(oldSentences[s]);
    }
    if (unheard.length > 0 || !wasFullyGenerated) {
      const parts = [];
      if (heard.length) parts.push(`Already spoken to user: "${heard.join(' ')}"`);
      if (unheard.length) parts.push(`Unsaid remainder you were about to speak: "${unheard.join(' ')}"`);
      if (prevPrompt) parts.push(`Original user question: "${prevPrompt}"`);
      interruptedContext = parts.join('\n');
    }
  } else if (state.pendingDeferred) {
    interruptedContext = state.pendingDeferred;
  }

  state.playedUpTo = -1;
  state.sentenceTexts = {};
  state.pendingDeferred = interruptedContext;
  state.lastUserPrompt = transcript;
  lastBargeInAt = 0;
  if (interruptedContext) {
    addEvent('📝 Will address & finish my earlier point');
  }

  let seq = 0;
  const session = state.playbackSession;
  state.responseFullyGenerated = false;

  try {
    for await (const chunk of llmStreaming(transcript, interruptedContext)) {
      if (session !== state.playbackSession) break;
      addMessage('agent', chunk.delta);
      speak(chunk.delta, seq++);
    }

    if (session === state.playbackSession) {
      state.responseFullyGenerated = true;
      drainQueue(session);
      state.pendingDeferred = '';
    }
  } catch (err) {
    console.error('Turn handling error:', err);
    if (session === state.playbackSession) {
      setOrbState(running ? 'listening' : 'ready');
      setStatus(running ? 'Listening' : 'Ready');
      state.responseFullyGenerated = true;
      drainQueue(session);
    }
  }
}

async function startAgent() {
  if (running) return;

  if (!authToken) {
    showAuthModal();
    return;
  }
  if (tokensUsed >= maxTokens) {
    showQuotaModal();
    return;
  }

  running = true;
  sttMode = 'webspeech';
  consecutiveNetworkErrors = 0;
  setMicButtonActive(true);
  setOrbState('listening');
  setStatus('Listening');

  stopBargeInMonitor();
  try {
    await startBargeInMonitor();
  } catch (err) {
    setStatus('Microphone blocked');
    running = false;
    setMicButtonActive(false);
    setOrbState('ready');
    return;
  }

  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRecognition) {
    enableWhisperFallback('SpeechRecognition unsupported');
  } else {
    // Fresh session: reset lifecycle counters and build a new engine.
    consecutiveDeadRestarts = 0;
    rebuildsSinceResult = 0;
    recognition = createRecognition();

    try {
      recognition.start();
    } catch {}
    lastRecognitionActivity = Date.now();

    recognitionWatchdog = setInterval(() => {
      if (!running || sttMode !== 'webspeech' || !recognition) return;
      if (recognitionRestartPending) return;
      const idle = Date.now() - lastRecognitionActivity;
      if (idle > 25000 && !isAgentSpeaking()) {
        console.log(`🔄 Watchdog: recognition idle for ${(idle / 1000).toFixed(0)}s — forcing rebuild`);
        consecutiveDeadRestarts = 4; // next onend rebuilds a fresh engine
        try {
          recognition.stop();
        } catch {}
      }
    }, 10000);
  }

  // Greet immediately
  const greeting = "Hi! I'm listening — ask me anything, and feel free to interrupt me.";
  setOrbState('speaking');
  setStatus('Agent speaking');
  speak(greeting, 0);
}

function stopAgent() {
  running = false;
  sttMode = 'webspeech';
  consecutiveNetworkErrors = 0;
  stopBargeInMonitor();
  if (recognitionWatchdog) {
    clearInterval(recognitionWatchdog);
    recognitionWatchdog = null;
  }
  interruptPlayback();
  if (recognition) {
    try {
      recognition.onend = null;
      recognition.onerror = null;
      recognition.stop();
    } catch {}
    recognition = null;
  }
  setMicButtonActive(false);
  setOrbState('ready');
  setStatus('Ready');
}

// ---------------- wiring & initialization ----------------
if (isBrowser) {
  if (micBtn) {
    micBtn.addEventListener('click', () => {
      if (running) {
        stopAgent();
      } else {
        startAgent();
      }
    });
  }

  if (loginForm) {
    loginForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const key = (accessKeyInput?.value || '').trim();
      if (!key) return;

      const submitBtn = document.getElementById('loginSubmitBtn');
      if (submitBtn) submitBtn.disabled = true;
      if (loginError) loginError.style.display = 'none';

      try {
        const res = await fetch('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ key }),
        });
        const data = await res.json();
        if (!res.ok || !data.ok) {
          if (loginError) {
            loginError.textContent = data.error || 'Invalid key';
            loginError.style.display = 'block';
          }
          return;
        }

        authToken = data.token;
        localStorage.setItem('va_token', data.token);
        currentUserId = data.user;
        if (userNameEl) userNameEl.textContent = currentUserId;
        if (authBar) authBar.style.display = 'flex';
        updateQuotaUI(data.tokensUsed, data.maxTokens);
        hideAuthModal();
        addEvent(`🔓 Signed in as ${currentUserId}`);

        // Greet on first login
        const greeting = "Hi! I'm listening — ask me anything, and feel free to interrupt me.";
        setOrbState('speaking');
        setStatus('Agent speaking');
        speak(greeting, 0);
      } catch (err) {
        if (loginError) {
          loginError.textContent = `Login failed: ${err.message}`;
          loginError.style.display = 'block';
        }
      } finally {
        if (submitBtn) submitBtn.disabled = false;
      }
    });
  }

  if (logoutBtn) {
    logoutBtn.addEventListener('click', () => {
      stopAgent();
      authToken = null;
      currentUserId = null;
      localStorage.removeItem('va_token');
      if (authBar) authBar.style.display = 'none';
      showAuthModal();
      setStatus('Signed out');
    });
  }

  if (switchKeyBtn) {
    switchKeyBtn.addEventListener('click', () => {
      hideQuotaModal();
      authToken = null;
      currentUserId = null;
      localStorage.removeItem('va_token');
      if (authBar) authBar.style.display = 'none';
      showAuthModal();
    });
  }

  syncSpeakerSafeButton();
  if (speakerSafeBtn) {
    speakerSafeBtn.addEventListener('click', () => {
      speakerSafeMode = !speakerSafeMode;
      localStorage.setItem('va_speaker_safe', speakerSafeMode ? '1' : '0');
      syncSpeakerSafeButton();
    });
  }

  verifyAuthSession();
}

// Exports let bargeIn.test.js exercise the pure timing & echo rules in Node.
if (typeof module !== 'undefined') {
  module.exports = { bargeInTimingAction, BARGE_IN, isLikelyEcho, isStopCommand, stripAgentEcho };
}
