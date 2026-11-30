/* ======================================================================
   ECHO JOURNAL — prototype logic
   ----------------------------------------------------------------------
   What's real in this prototype:
   - Live mic capture + waveform via the Web Audio API
   - Speech-to-text via the browser's SpeechRecognition API
   - Silence-based auto-stop
   - Editable transcript + confidence flagging
   - Local tagging (mood / topic / people / location) via a naive
     keyword heuristic — see tagEntry() below for where a real LLM
     call belongs
   - Entries persisted to localStorage, a Timeline view, and a basic
     weekly Patterns view

   What's deliberately mocked / simplified (see README for why):
   - Tagging is regex/keyword based, not an LLM. Swap tagEntry() for
     a fetch() to your own backend (which calls the Claude API) —
     never call a model API with a secret key from client-side JS.
   - "Mixed language" support is a language *picker*, not true
     per-utterance code-switch detection. Browser SpeechRecognition
     can only listen in one declared language at a time. Whisper-class
     ASR models handle real code-switching — that's the intended
     production swap.
   ====================================================================== */

const STORAGE_KEY = "echo-journal-entries";

/* ---------- state ---------- */

let entries = loadEntries();
let recognition = null;
let audioCtx = null;
let analyser = null;
let micStream = null;
let silenceTimer = null;
let isListening = false;
let currentConfidence = null;

/* ---------- elements ---------- */

const micButton = document.getElementById("mic-button");
const statusLine = document.getElementById("status-line");
const waveformCanvas = document.getElementById("waveform");
const waveformCtx = waveformCanvas.getContext("2d");
const transcriptCard = document.getElementById("transcript-card");
const transcriptText = document.getElementById("transcript-text");
const transcriptTags = document.getElementById("transcript-tags");
const confidenceNote = document.getElementById("confidence-note");
const saveBtn = document.getElementById("save-btn");
const discardBtn = document.getElementById("discard-btn");
const langSelect = document.getElementById("lang-select");
const tabButtons = document.querySelectorAll(".tab-btn");

/* ======================================================================
   SPEECH RECOGNITION
   ====================================================================== */

function buildRecognition() {
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRecognition) {
    statusLine.textContent = "This browser can't do speech recognition — try Chrome.";
    micButton.disabled = true;
    return null;
  }

  const rec = new SpeechRecognition();
  rec.lang = langSelect.value;
  rec.continuous = false;
  rec.interimResults = true;
  rec.maxAlternatives = 1;

  rec.onresult = (event) => {
    let transcript = "";
    let confidence = null;

    for (let i = 0; i < event.results.length; i++) {
      transcript += event.results[i][0].transcript;
      if (event.results[i].isFinal) {
        // Chrome reports a real confidence value on final results;
        // other engines sometimes return 0/undefined — treat that
        // as "unknown" rather than "bad".
        confidence = event.results[i][0].confidence || null;
      }
    }

    transcriptText.textContent = transcript.trim();
    currentConfidence = confidence;
  };

  rec.onspeechend = () => {
    // Belt-and-suspenders: the engine itself can also decide speech
    // has ended, independent of our own amplitude-based timer below.
    stopListening();
  };

  rec.onerror = (event) => {
    if (event.error === "no-speech") {
      statusLine.textContent = "Didn't catch anything — try again?";
    } else {
      // Never blame the user's accent or mic for a recognizer error —
      // fall back gracefully instead of surfacing a raw error.
      statusLine.textContent = "Had trouble hearing that — want to try again?";
    }
    resetToIdle();
  };

  rec.onend = () => {
    if (transcriptText.textContent.trim().length > 0) {
      showTranscriptCard();
    } else {
      resetToIdle();
    }
  };

  return rec;
}

/* ======================================================================
   MIC + WAVEFORM + SILENCE DETECTION
   ====================================================================== */

async function startListening() {
  if (isListening) return;

  try {
    micStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
  } catch (err) {
    statusLine.textContent = "Couldn't access the mic — check permissions.";
    return;
  }

  audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  const source = audioCtx.createMediaStreamSource(micStream);
  analyser = audioCtx.createAnalyser();
  analyser.fftSize = 512;
  source.connect(analyser);

  isListening = true;
  micButton.classList.add("listening");
  statusLine.textContent = "Go ahead.";
  transcriptCard.classList.add("hidden");
  transcriptText.textContent = "";
  currentConfidence = null;

  recognition = buildRecognition();
  if (recognition) {
    try {
      recognition.start();
    } catch (e) {
      /* already started — ignore */
    }
  }

  drawWaveform();
  armSilenceWatcher();
}

function stopListening() {
  if (!isListening) return;
  isListening = false;
  micButton.classList.remove("listening");

  clearTimeout(silenceTimer);

  if (recognition) {
    try { recognition.stop(); } catch (e) {}
  }
  if (micStream) {
    micStream.getTracks().forEach((t) => t.stop());
  }
  if (audioCtx) {
    audioCtx.close();
  }

  statusLine.textContent = "Thinking…";
}

function resetToIdle() {
  transcriptCard.classList.add("hidden");
  setTimeout(() => {
    if (!isListening) statusLine.textContent = "Tap to talk.";
  }, 1400);
}

// Auto-stop after ~2.5s of near-silence, without cutting off a word
// that's still trailing — we re-arm the timer on every loud frame.
function armSilenceWatcher() {
  const data = new Uint8Array(analyser.frequencyBinCount);
  const SILENCE_MS = 2500;
  const VOLUME_FLOOR = 8; // tuned for typical laptop mics

  function tick() {
    if (!isListening) return;
    analyser.getByteFrequencyData(data);
    const avg = data.reduce((a, b) => a + b, 0) / data.length;

    if (avg > VOLUME_FLOOR) {
      clearTimeout(silenceTimer);
      silenceTimer = setTimeout(stopListening, SILENCE_MS);
    }
    requestAnimationFrame(tick);
  }

  silenceTimer = setTimeout(stopListening, SILENCE_MS);
  tick();
}

function drawWaveform() {
  if (!isListening || !analyser) {
    waveformCtx.clearRect(0, 0, waveformCanvas.width, waveformCanvas.height);
    return;
  }

  const data = new Uint8Array(analyser.frequencyBinCount);
  analyser.getByteFrequencyData(data);

  waveformCtx.clearRect(0, 0, waveformCanvas.width, waveformCanvas.height);
  const barCount = 32;
  const step = Math.floor(data.length / barCount);
  const barWidth = waveformCanvas.width / barCount;

  // Low-confidence-looking input (very quiet / very noisy) gets a
  // muted color instead of a hard error — the point is to inform,
  // not to block capture.
  const amplitudeSample = data.reduce((a, b) => a + b, 0) / data.length;
  const color = amplitudeSample < 4 ? "#4a5559" : "#e8a33d";
  waveformCtx.fillStyle = color;

  for (let i = 0; i < barCount; i++) {
    const v = data[i * step] / 255;
    const h = Math.max(4, v * waveformCanvas.height);
    const x = i * barWidth;
    const y = (waveformCanvas.height - h) / 2;
    waveformCtx.fillRect(x + 1, y, barWidth - 2, h);
  }

  requestAnimationFrame(drawWaveform);
}

/* ======================================================================
   TRANSCRIPT CARD / CONFIRMATION
   ====================================================================== */

function showTranscriptCard() {
  transcriptCard.classList.remove("hidden");

  if (currentConfidence !== null && currentConfidence < 0.6) {
    confidenceNote.textContent = "I caught most of that — check the text below.";
  } else {
    confidenceNote.textContent = "";
  }

  const draft = tagEntry(transcriptText.textContent);
  renderTagChips(draft);
  statusLine.textContent = "Noted.";
}

function renderTagChips(draft) {
  transcriptTags.innerHTML = "";
  const chips = [];
  if (draft.mood) chips.push(draft.mood);
  draft.topics.forEach((t) => chips.push(t));
  draft.people.forEach((p) => chips.push("@" + p));
  if (draft.location) chips.push("📍 " + draft.location);
  draft.languages.forEach((l) => chips.push(l));

  chips.forEach((c) => {
    const span = document.createElement("span");
    span.className = "tag";
    span.textContent = c;
    transcriptTags.appendChild(span);
  });
}

/* ======================================================================
   TAGGING — PLACEHOLDER FOR THE REAL LLM CALL
   ----------------------------------------------------------------------
   In production this function should POST the transcript to your own
   backend, which calls an LLM (e.g. the Claude API) with a prompt like:

     "Extract mood, topics, people mentioned, and location from this
      journal entry. Respond as JSON: {mood, topics[], people[], location}"

   Never put an API key in this client-side file. This local version
   uses simple keyword matching so the prototype works with zero
   backend and zero cost.
   ====================================================================== */

function tagEntry(text) {
  const lower = text.toLowerCase();

  const moodMap = {
    frustrated: ["annoyed", "frustrat", "ugh", "angry"],
    anxious: ["worried", "anxious", "nervous", "stressed"],
    happy: ["excited", "great", "happy", "glad", "love"],
    tired: ["exhausted", "tired", "drained", "sleepy"],
    reflective: ["thinking", "wonder", "realized", "maybe i"],
  };

  let mood = null;
  for (const [m, keywords] of Object.entries(moodMap)) {
    if (keywords.some((k) => lower.includes(k))) { mood = m; break; }
  }

  const topicMap = {
    work: ["meeting", "deadline", "boss", "project", "work"],
    family: ["mom", "dad", "sister", "brother", "family", "kids"],
    health: ["sleep", "tired", "doctor", "workout", "gym"],
    money: ["money", "rent", "budget", "pay", "salary"],
  };

  const topics = Object.entries(topicMap)
    .filter(([, keywords]) => keywords.some((k) => lower.includes(k)))
    .map(([topic]) => topic);

  // Very naive "person" extraction: capitalized words that aren't
  // sentence-starters. Good enough for a prototype demo.
  const words = text.split(/\s+/);
  const people = [...new Set(
    words.filter((w, i) => i > 0 && /^[A-Z][a-z]+$/.test(w))
  )].slice(0, 3);

  const locationMatch = text.match(/\bat ([A-Z][a-zA-Z]+)\b/);
  const location = locationMatch ? locationMatch[1] : null;

  return {
    mood,
    topics,
    people,
    location,
    languages: [langSelect.value],
  };
}

/* ======================================================================
   STORAGE
   ====================================================================== */

function loadEntries() {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY)) || [];
  } catch (e) {
    return [];
  }
}

function saveEntries() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(entries));
}

function addEntry(rawTranscript, editedTranscript, draft, confidence) {
  entries.unshift({
    id: Date.now(),
    timestamp: new Date().toISOString(),
    rawTranscript,
    editedTranscript,
    confidence,
    ...draft,
  });
  saveEntries();
  renderTimeline();
  renderPatterns();
}

/* ======================================================================
   TIMELINE VIEW
   ====================================================================== */

function renderTimeline() {
  const list = document.getElementById("timeline-list");
  if (entries.length === 0) {
    list.innerHTML = '<p class="empty-note">Nothing captured yet. Talk to start one.</p>';
    return;
  }

  list.innerHTML = "";
  entries.forEach((entry) => {
    const card = document.createElement("div");
    card.className = "timeline-entry";

    const time = document.createElement("div");
    time.className = "timeline-entry-time";
    time.textContent = formatTimestamp(entry.timestamp);

    const text = document.createElement("div");
    text.className = "timeline-entry-text";
    text.textContent = entry.editedTranscript;

    const tagRow = document.createElement("div");
    tagRow.className = "transcript-tags";
    [entry.mood, ...(entry.topics || []), entry.location]
      .filter(Boolean)
      .forEach((label) => {
        const chip = document.createElement("span");
        chip.className = "tag";
        chip.textContent = label;
        tagRow.appendChild(chip);
      });

    card.appendChild(time);
    card.appendChild(text);
    card.appendChild(tagRow);
    list.appendChild(card);
  });
}

function formatTimestamp(iso) {
  const d = new Date(iso);
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" }) +
    " · " + d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

/* ======================================================================
   PATTERNS VIEW — simple 7-day frequency recap
   ====================================================================== */

function renderPatterns() {
  const body = document.getElementById("patterns-body");
  const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const recent = entries.filter((e) => new Date(e.timestamp).getTime() >= weekAgo);

  if (recent.length < 3) {
    body.innerHTML = '<p class="empty-note">Patterns show up once you have a few entries.</p>';
    return;
  }

  const counts = {};
  recent.forEach((e) => {
    [e.mood, ...(e.topics || [])].filter(Boolean).forEach((label) => {
      counts[label] = (counts[label] || 0) + 1;
    });
  });

  const sorted = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 6);
  const max = sorted.length ? sorted[0][1] : 1;

  body.innerHTML = "";
  sorted.forEach(([label, count]) => {
    const row = document.createElement("div");
    row.className = "pattern-row";
    row.innerHTML = `
      <div class="pattern-label"><span>${label}</span><span>${count}×</span></div>
      <div class="pattern-bar-track">
        <div class="pattern-bar-fill" style="width:${(count / max) * 100}%"></div>
      </div>`;
    body.appendChild(row);
  });
}

/* ======================================================================
   EVENT WIRING
   ====================================================================== */

micButton.addEventListener("click", () => {
  if (isListening) {
    stopListening();
  } else {
    startListening();
  }
});

saveBtn.addEventListener("click", () => {
  const raw = transcriptText.textContent.trim();
  const edited = transcriptText.textContent.trim();
  const draft = tagEntry(edited);
  addEntry(raw, edited, draft, currentConfidence);
  transcriptCard.classList.add("hidden");
  statusLine.textContent = "Saved.";
  resetToIdle();
});

discardBtn.addEventListener("click", () => {
  transcriptCard.classList.add("hidden");
  resetToIdle();
});

tabButtons.forEach((btn) => {
  btn.addEventListener("click", () => {
    tabButtons.forEach((b) => b.classList.remove("tab-active"));
    btn.classList.add("tab-active");

    document.querySelectorAll(".view").forEach((v) => v.classList.remove("view-active"));
    document.getElementById("view-" + btn.dataset.view).classList.add("view-active");
  });
});

/* ---------- initial render ---------- */

renderTimeline();
renderPatterns();
