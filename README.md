# Echo Journal

A voice-first memory capture app. Talk for 10–15 seconds whenever a thought
crosses your mind — no formatting, no typing, no app you have to "remember"
to open. Echo Journal transcribes it, tags it quietly in the background, and
surfaces patterns in how you've been thinking and feeling, over time.

This repo is a **working prototype**, not a finished product — built to
demo the core capture loop and make the idea concrete enough to pitch.

## Try it

No build step. Open `index.html` in **Chrome** (Web Speech API support is
best there) and allow mic access.

```
git clone <this-repo>
cd echo-journal
open index.html      # or just double-click it
```

## What the prototype actually does

| Feature | Status |
|---|---|
| Tap-to-talk capture with live waveform | ✅ real (Web Audio API) |
| Speech-to-text | ✅ real (browser `SpeechRecognition`) |
| Auto-stop after ~2.5s of silence | ✅ real (amplitude-based timer) |
| Editable transcript + low-confidence flagging | ✅ real |
| Mood / topic / people / location tagging | ⚠️ mocked — keyword heuristic standing in for an LLM call (see below) |
| Mixed-language / code-switch detection | ⚠️ simplified — a language picker, not true per-utterance detection (see below) |
| Timeline + weekly "Patterns" recap | ✅ real, localStorage-backed |

### Why tagging is mocked

Calling an LLM API requires a secret key, which should never live in
client-side JavaScript. `tagEntry()` in `app.js` is written as a drop-in
replacement point: swap it for a `fetch()` to your own backend route, which
calls the Claude API with a prompt like:

```
Extract mood, topics, people mentioned, and location from this
journal entry. Respond as JSON: {mood, topics[], people[], location}
```

### Why mixed-language support is simplified

The browser's native `SpeechRecognition` API only listens in one declared
language at a time — it can't detect code-switching within a single
sentence (e.g. Hindi-English, which is extremely common for the target
audience). The production version should replace browser ASR with a
Whisper-class model via API, which handles this natively. The data model
already has a `languages[]` field per entry so this swap doesn't require a
schema change.

## Data model

Each entry saved to `localStorage`:

```json
{
  "id": 1234567890,
  "timestamp": "2026-11-30T10:15:00.000Z",
  "rawTranscript": "as captured",
  "editedTranscript": "after any user edits",
  "confidence": 0.82,
  "mood": "reflective",
  "topics": ["work"],
  "people": ["Priya"],
  "location": "office",
  "languages": ["en-US"]
}
```

## Known limitations (prototype, not production)

- No auth, no cloud sync — everything lives in one browser's `localStorage`.
- No real encryption at rest. Given the content is often confessional,
  **on-device processing or strong encryption is a trust requirement for
  any real version of this product**, not a nice-to-have.
- Tagging accuracy is intentionally low-effort — it exists to show where
  the real model call plugs in, not to be accurate.
- Browser speech recognition quality varies a lot by accent; swapping to a
  Whisper-class API is the planned fix.

## Roadmap if this moves past prototype

1. Replace browser ASR with a Whisper-class API for better accent and
   code-switching support.
2. Replace the keyword tagger with a real LLM call via a backend proxy.
3. Add on-device encryption or an end-to-end encrypted sync layer before
   any entries leave the device.
4. Build the weekly recap into a proactive surface (notification or
   digest), not just a tab you have to open.

## File structure

```
echo-journal/
├── index.html    # app shell, three views: Capture / Timeline / Patterns
├── style.css     # dark, low-distraction UI
├── app.js        # mic capture, waveform, recognition, tagging, storage
└── README.md
```
