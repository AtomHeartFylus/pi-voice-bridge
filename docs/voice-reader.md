# Final-response reader

An **opt-in mode, off by default**:

```powershell
pi --voice-reader on
```

Selecting the reader requires launching or **restarting Pi with `--voice-reader on` in that process**, plus effective `finalReaderEnabled` permission and active TTS (`--voice-tts on`, the default). With no saved override, the flag supplies the bootstrap permission; a saved OFF wins, and a saved ON alone never reads. Saving ON and `/reload` cannot select an unflagged process. There is no in-session reader activation command. The process selection does not lapse on `/new`, `/resume` or switching conversations within that process; each queued reply still keeps its original session/branch anchors. Saved permission is user-scoped, but selection is not shared with other Pi processes. See [voice settings](voice-settings.md). It works without another extension, a named persona, a microphone or the remote-control host. Busy steering, auto-send and remote-control selection are separate opt-ins.

Updating `.mjs` code requires a new Pi process for reliable adoption: `/reload` does not guarantee refreshed modules. Preference-only changes can be reloaded with the loaded implementation unchanged. The old persona-scoped reader flag and saved key do not enable this broader mode; [activate it deliberately](voice-settings.md#upgrading-legacy-optional-modes).

## What it reads

All eligible nonempty **assistant final responses** admitted in the current session and branch, including replies to typed, voice and steering input. Voice origin is not required. Thinking, tool calls/results, custom messages and extension metadata are not read; another extension's metadata grants no special speech permission. A model-limit-truncated response can be read as the visible final text, without inventing a continuation. Aborted/error output is not assumed final.

Responses are anchored to actual session branch IDs, not text equality. Distinct responses with identical text are both read. A final not yet attributable remains visibly pending within the bounds below; later finals on its own branch wait for attribution. Finals belonging to the current branch can overtake items held for another branch or session, without reading the foreign text there.

## Ordering, interruption and resumption

Playback is **FIFO among eligible current-branch items**, not one global FIFO. Held foreign items remain queued and can resume when their original anchors are current; they do not block eligible current-branch finals. New turns, ordinary input, other finals and wake do not interrupt active reading. Audio can continue without waiting for Pi to be idle.

The reader queue and the collector's not-yet-attributed pending queue are **each limited to 64 replies and 262,144 UTF-16 code units of retained spoken text**. The reader count includes active and foreign-held replies, and acknowledged segments still occupy capacity until their item is removed. On overflow, the oldest waiting items, including foreign-held ones, are evicted until the new final fits. Active playback is never evicted or interrupted. An oversized final, or one that cannot fit alongside active text, is rejected whole rather than truncated. A visible warning reports the limit; omitted reading remains text-only in the unchanged conversation and is not automatically retried. These are memory limits, not an audio-duration limit. A final containing text the speech channel cannot accept (control characters such as ESC, vertical tab or form feed, or ill-formed Unicode) is checked as a whole when it arrives, before it enters either queue. It is skipped whole with a count-only notice: it is never altered, never evicts another reply and never waits for attribution or blocks later finals. Its text stays in the conversation.

Each module retains at most **512 recent anchor IDs** for deduplication; queued/active reader anchors are also protected independently. This is not a permanent exactly-once guarantee: a cloned event for an anchor older than that window can be admitted again, and an unresolved item evicted before it has an anchor can be re-presented by a clone. The original message object remains weakly deduplicated. VoiceBridge never scans saved conversation history to enqueue it automatically. Queue eviction does not delete conversation text.

**F6 or the optional remote toggle is a deliberate exception**: it requests player stop and waits for actual close before opening the microphone. Without confirmation capture does not start, and no delayed recording remains pending. After capture/ASR closes, including cancellation or error, the remainder resumes, followed by the queue in order. Reader mode does not broaden input/session/branch guards, draft handling or auto-send.

An already playing [ordinary voice-attributed reply](backends.md#long-ordinary-voice-replies) keeps its logical audio ownership across all child batches. A queued reader does not interleave during child-free gaps and is reconsidered after that owner releases the channel. Ordinary interruption does not acquire this reader's persistent resume behavior, and the ordinary 65,536-unit bound does not redefine reader admission or queue limits.

The bridge prepares synthesis in batches; the reference adapter loads Kokoro once per batch. Custom backends follow the [batch protocol](backends.md). Each sentence/segment plays sequentially. Segments are at most 240 Unicode code points, preferably split at sentence or word boundaries. Progress advances only after completed playback of a segment is acknowledged. The reference adapter acknowledges after its synchronous player call returns; custom backends must report completed playback, not just generated audio. Formatting-only whitespace is not a spoken word. No word/time alignment or sample-accurate progress is claimed.

If capture interrupts an unconfirmed segment, resumption **repeats that short segment from the beginning**: a little overlap is possible, rather than skipping remaining words. Valid acknowledgements already in transit are still considered before close. This is protocol/player evidence, not proof a person heard every word or that physical hardware works.

## Voluntary stop and errors

- Esc during an active reader speech operation (including synthesis or waiting for actual close), remote cancel when not canceling capture, or `/voice pause`: voluntary pause; remaining content and later finals stay queued. An idle, paused, foreign-held or awaiting-provenance queue alone does not consume Esc; Pi's normal interrupt controls remain available.
- `/voice resume`: explicitly resume; after an error, retry the remainder. Capture ending does not undo an existing voluntary pause.
- `/voice status`: show counts and pause reasons, without transmitting queued text to an external service.

Synthesis/protocol/player errors and missing confirmations are visible and retain remaining work. There is no infinite automatic retry. Manual recovery may repeat the last unconfirmed segment. After `/tree`, replies on the new branch are not read until `/voice resume`; the context hold preserves the queue **while the same extension runtime remains**. Resume requires the originating session and response anchors on the current branch; `/voice resume` must not move queued text into an unrelated branch. Context changes do not broaden voice input. If Pi replaces the runtime (including `/new`, session change or `/reload`), the limitation below applies instead.

Closing settings, diagnostics or setup wakes eligible queued reading without clearing voluntary, error, capture or context holds. These dialogs gate playback, not admission of otherwise eligible finals.

Queue and progress are **in memory**. Persistence after crash, shutdown or replacement of the process **or extension runtime** is not promised; remaining work is reported before shutdown. An unchanged Pi PID alone does not prove the old queue is recoverable in the new runtime. Text remains in the conversation, but that is not a persistent queue. Response text is not automatically logged to disk.

## Qualification

Tests use fake recorder/player/backend, plus the Python protocol with injected runtime and player: no microphone, playback or remote model in qualification. Simulated tests do not establish physical hardware operation or adoption in a live Pi process. Physical testing requires separate consent.
