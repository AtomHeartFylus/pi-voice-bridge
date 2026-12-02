# Orchestrator finals reader

An **opt-in mode, off by default**:

```powershell
pi -e <package-directory> --voice-orchestrator-reader on
```

Saved preferences take precedence over CLI bootstrap settings; see [voice settings](voice-settings.md). Requires `--voice-tts on` (default) and a live **Orchestrator** owner verified through the local pi-persona bus already used by the remote. It does not install pi-persona or other components. Without that provider or with another persona, it admits no new finals and shows a paused state, without reading other roles' content. A microphone is not required for the reader alone. An already configured G16 also requires `--voice-orchestrator on`, the local host and launcher; dictation while Pi works requires `--voice-busy-steering on`. Auto-send remains a separate opt-in.

Updating `.mjs` code requires a new Pi process for reliable adoption: `/reload` does not guarantee refreshed modules. Preference-only changes can be reloaded with the loaded implementation unchanged. Do not start a second competing Orchestrator receiver.

## What it reads

All nonempty **assistant final responses addressed to the user** admitted while the owner is Orchestrator: typed, voice, steering and finals produced after peer/native wake. Voice origin is not required. Thinking, tool calls/results, raw peer messages and custom metadata are not read. A model-limit-truncated response can be read as the visible final text, without inventing a continuation. Aborted/error output is not assumed final.

Responses are anchored to actual session branch IDs, not text equality. Distinct responses with identical text are both read; a repeated event/ID does not produce a second copy. A final not yet attributable remains recoverable and visibly pending; later finals do not overtake it.

## Ordering, interruption and resumption

The queue is FIFO **without expiry or automatic discard**. New turns, ordinary input, other finals and wake neither cancel nor interrupt admitted reading. Audio can continue without waiting for Pi to be idle.

**G16/F6 is a deliberate exception**: it requests player stop and waits for actual close before opening the microphone. Without confirmation capture does not start, and no delayed recording remains pending. After capture/ASR closes, including cancellation or error, the remainder resumes, followed by the queue in order. Reader mode does not broaden input/session/branch guards, draft handling or auto-send.

An already playing [ordinary voice-attributed reply](backends.md#long-ordinary-voice-replies) keeps its logical audio ownership across all child batches. A queued reader does not interleave during child-free gaps and is reconsidered after that owner releases the channel. Ordinary interruption does not acquire this reader's persistent resume behavior, and the ordinary 65,536-unit bound does not redefine reader admission or queue limits.

The bridge prepares synthesis in batches; the reference adapter loads Kokoro once per batch. Custom backends follow the [batch protocol](backends.md). Each sentence/segment plays sequentially. Segments are at most 240 Unicode code points, preferably split at sentence or word boundaries. Progress advances only after completed playback of a segment is acknowledged. The reference adapter acknowledges after its synchronous player call returns; custom backends must report completed playback, not just generated audio. Formatting-only whitespace is not a spoken word. No word/time alignment or sample-accurate progress is claimed.

If G16 interrupts an unconfirmed segment, resumption **repeats that short segment from the beginning**: a little overlap is possible, rather than skipping remaining words. Valid acknowledgements already in transit are still considered before close. This is protocol/player evidence, not proof a person heard every word or that physical hardware works.

## Voluntary stop and errors

- Esc during reading, G17 when not canceling capture, or `/voice pause`: voluntary pause; remaining content and later finals stay queued.
- `/voice resume`: explicitly resume; after an error, retry the remainder. Capture ending does not undo an existing voluntary pause.
- `/voice status`: show counts and pause reasons, without transmitting queued text to an external service.

Synthesis/protocol/player errors and missing confirmations are visible and retain remaining work. There is no infinite automatic retry. Manual recovery may repeat the last unconfirmed segment. Persona/session changes or navigation can context-pause the queue without deleting it **while the same extension runtime remains**; the verified owner can explicitly resume it. Context changes do not broaden voice input. If Pi replaces the runtime (including `/new`, session change or `/reload`), the limitation below applies instead.

Queue and progress are **in memory**. Persistence after crash, shutdown or replacement of the process **or extension runtime** is not promised; remaining work is reported before shutdown. An unchanged Pi PID alone does not prove the old queue is recoverable in the new runtime. Text remains in the conversation, but that is not a persistent queue. Response text is not automatically logged to disk.

## Qualification

Tests use fake recorder/player/backend, plus the Python protocol with injected runtime and player: no microphone, playback or remote model in qualification. Simulated tests do not establish physical hardware operation or adoption in a live Pi process. Physical testing requires separate consent.
