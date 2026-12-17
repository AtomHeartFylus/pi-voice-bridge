# Measuring an ordinary voice turn

These are **developer hooks**, not a new voice mode or an always-on trace. No
setting enables collection. The normal extension, capture child and Python CLI
have no sink. The fixtures below use synthetic clocks, simulated hardware and no
provider. They check *where* time is measured, not how fast the product is.

From the source checkout, use the [reviewed Windows tools](installation.md#reproducible-windows-development-gate):

```powershell
node --test tests/voice-turn-timing.test.js tests/stt-timing.test.mjs tests/stt-ipc.test.js tests/stt-mic.test.js tests/backend-adapters.test.js tests/response-speech.test.js
if ($LASTEXITCODE -ne 0) { throw 'Voice timing regression' }
& $env:PI_VOICE_TEST_PYTHON -I -B -m unittest discover -s tests -p test_kokoro_speak.py
if ($LASTEXITCODE -ne 0) { throw 'Player timing regression' }
```

## What the intervals mean

Inject `onTiming({ stage, durationMs })` and optionally `timingNow()` (monotonic
milliseconds, default `performance.now()`) into the tested JS function. A sink
must be trusted, bounded and nonblocking. Store only stage names and durations;
never text, PCM, paths, prompts, credentials, session IDs or wall-clock times.
A missing interval is not a zero. Do not retry an uncertain submission to fill a gap.

| Clock / entry | Stage | Start → end |
| --- | --- | --- |
| Pi `install` | `f6-to-recording` | Local F6 request, including any playback handoff → recorder acknowledgement, not the beep or actual input level. |
| Pi | `f7-to-capture-close` | Accepted F7 finish → child close, even if the result cannot be used. |
| Pi | `f7-to-validated-transcript` | F7 → validated, current transcript eligible for draft or auto-send after close. Not editor rendering or delivery. Silence, discarded results and timer-only finishes are not samples. |
| Pi | `submission-to-settled` | Observed Enter for a tracked draft or automatic request → locally attributed, eligible settled reply. Includes waiting for Pi. Not confirmation by the provider. |
| Pi | `f6-to-first-speaking` | F6 → first accepted speaking state across the matching reply, including dictation, review and waiting. Not physical sound. |
| Pi | `speech-request-to-speaking` | Ordinary speech ticket request → first accepted `speaking` state on that ticket. Long replies can have several tickets. Not audible onset or successful playback. |
| Pi | `capture-cancel-to-close`, `speech-stop-to-close` | Cancellation or stop request → observed closure of the owned child or ticket. A kill request, timeout or protocol `done` is insufficient. |
| Capture `manualIpcTrial` / `runTrial` | `capture-prepare` | Start → successful return of the injected warmup, before waiting for recording consent. |
| Reference `loadSttBackend` | `model-verify`, `model-load` | Size and hash checks of both files; then native import, path checks, model loads, validation and VAD session construction. Silence warmup is outside `model-load`. |
| Kokoro `run` | `synthesisToPlayerMs` | Per segment: synthesis start → player invocation, including encoding and `speaking` emission, excluding engine startup and playback time. Reported after return or exception. |

Capture hooks are local: pass the same options to the trial and to its `warm`
function's reference loader to observe nested durations. Custom factories still
receive only `options`. For Python, inject `duration_sink(name, milliseconds)` and
optionally `clock_fn` in seconds (default `time.perf_counter`). Neither protocol
carries timing fields. Do not subtract timestamps across processes or add nested
intervals. In particular, adding the rows does not yield F6-to-audible latency:
speaking, review, queueing and gaps between stages matter.

## Repeatable comparison for a separately approved device trial

1. Fix package digest, host, adapter and model versions, language/voice, machine,
   power mode, input/output devices, review policy and responder. Use the same
   non-private task list and order-balanced short and long utterances, with
   negations and technical identifiers. Keep silence and interruption trials
   separate. Predeclare counts and timeouts; aim for at least 40 attempts per
   condition before interpreting a tail percentile.
2. **Cold process:** first turn in a fresh Pi process per attempt. **Repeat:**
   next turn in that process after complete closure, using the same configuration.
   Alternate tasks across pairs. The OS file cache may be warm in either case.
   The current children are per request: repetition does not imply a resident
   model. Report actual model reuse as a separate condition only if demonstrated.
3. For each stage and condition report `n` observed / attempted, missing endpoints
   by reason, and p50/p95 in ms (sort observations; one-based rank `ceil(p*n)`).
   Never pool stages or replace missing results with the timeout. For whole-turn
   waiting, separately observe F6 → first speech acknowledgement on a single
   parent clock, and report speaking and review time separately. Only an approved
   physical observation can establish audible onset or perceived interruption.
4. Sample the combined working set of the isolated process tree at a fixed cadence
   (e.g. 50 ms) from before F6 through closure. Report peak MiB, idle baseline,
   cadence and any missed children; this is a sampled peak and may double-count
   shared pages. Record only counts: missed intended turns, unexpected sends,
   manual corrections, exact identifiers correct / attempted, failed stops and
   interrupted turns. Keep participant judgment separate from machine timings.

Real inference, capture, playback and provider calls require separate approval.
Do not use a personal profile or publish logs or recordings as part of this check.
