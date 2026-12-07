# Replaceable speech backends

VoiceBridge owns Pi integration, capture consent, transcript review, cancellation,
context freshness and reader queues. It does not prescribe a speech engine, voice
or language. Its current capture/control implementation is qualified on Windows
x64; replaceable engines do not imply cross-platform capture support.

The bundled Whisper/Silero STT and Kokoro TTS implementations are reference
adapters. Their local defaults are Italian and Kokoro's `im_nicola`; alternative
adapters need not use those languages, voices, models or runtimes.

## Configuration

Use `/voice-settings` to save overrides in `<agent-dir>/voice-bridge.json`.
Backend/path changes require an explicit preference reload with unchanged code.
Updating module code requires a fresh Pi process with the qualified loader.
Nothing here automatically reloads Pi, opens a microphone or plays a test.

Optional settings:

| Setting | Environment bootstrap | Meaning |
| --- | --- | --- |
| `sttAdapter` | `PI_VOICE_STT_ADAPTER` | Absolute path to a trusted STT module |
| `sttOptions` | `PI_VOICE_STT_OPTIONS` | JSON object passed to the STT factory |
| `ttsCommand` | `PI_VOICE_TTS_COMMAND` | Absolute executable path for a TTS adapter |
| `ttsArgs` | `PI_VOICE_TTS_ARGS` | JSON string array of arguments, without a shell |
| `ttsOptions` | `PI_VOICE_TTS_OPTIONS` | JSON object included in the TTS stdin request |

For environment-bootstrap static diagnostics use `node scripts/doctor.js
--no-audio --stt on|off --tts on|off` (both default to `on`). Disabled directions
require no assets, but provided options, arguments and paths must still be
schema-valid. This command does not read saved preferences or inspect a running
Pi process. The wizard checks its selected preview through the same static
service. Neither path executes adapters, imports native libraries or proves
custom protocol/inference/audio; checks return bounded statuses and remediation
without echoing raw adapter options or errors.

A configured TTS backend is not a generic typed-reply reader. Ordinary playback
remains voice-attributed; the optional all-final reader has separate enabled-mode
and current-session/branch provenance requirements. TTS-only setup explicitly offers
[backend-only preparation](configuration.md#tts-only-is-backend-preparation-not-a-generic-reader)
without adding a speech trigger or enabling reader, remote control or auto-send.
Saved/pending preferences are not an active reading permission.

Options must be plain JSON objects of at most 4096 UTF-8 bytes and at most five
nested levels, with finite numeric values and no prototype-manipulating keys.
`ttsArgs` accepts at most 32 strings, each at most 2048 characters, with no control
characters; it requires a selected `ttsCommand` whenever TTS is enabled. A
schema-valid argument draft may remain saved while TTS is disabled; it is excluded
from the active runtime environment and must pass the relationship check before
TTS is enabled again. Paths must be absolute.

Options and argument arrays are configuration, **not credential storage**. They
can be visible during deliberate settings/setup review and are saved locally;
use a separately reviewed adapter credential mechanism rather than embedding
secrets. Incidental settings success/error notifications and diagnostic summaries
do not serialize their values. This does not sanitize arbitrary custom adapter
traffic or raw installer/engine logs: review those locally before sharing.
Reference engines run locally, but sending a transcript to Pi still uses Pi's
selected provider. Custom adapters may contact other services. Shell-free
invocation, environment filtering and contained directories are not OS sandboxes.
Static checks are not network-isolation or inference proof. Resolved transitive
runtime artifacts and their license obligations require separate provisioning
qualification; expected hashes alone are not signatures or legal clearance.

Persisted overrides take precedence over bootstrap environment values. Removing
an override restores inheritance; it does not necessarily select the reference
adapter if an environment override remains. Invalid configuration or an adapter
failure is an error, not permission to fall back to another engine.

Example persisted values (replace paths with reviewed implementations):

```json
{
  "version": 1,
  "values": {
    "sttAdapter": "D:/Speech/my-stt.mjs",
    "sttOptions": { "language": "en" },
    "ttsCommand": "D:/Speech/tts-adapter.exe",
    "ttsArgs": ["--profile", "local"],
    "ttsOptions": { "voice": "my-voice", "language": "en-us" }
  }
}
```

These are extension points, not automatically supported third-party engines. A
wrapper must implement the contracts below. No engine is installed, downloaded
or contacted merely by saving these settings. The adapter determines which
voice/language values it supports and must reject unsupported requests.

## STT adapter contract

A trusted JavaScript module exports an asynchronous factory:

```js
export async function createSttBackend({ options }) {
  // Initialize your chosen engine here, without opening a microphone.
  return {
    async transcribe(pcm, { sampleRate, signal }) {
      // pcm: complete, validated mono Float32Array at 16000 Hz.
      // Treat the borrowed samples as read-only; do not retain them.
      // Return one of the exact result shapes below.
    },
    async dispose() {
      // Release this engine's resources, including failure paths.
    }
  };
}
```

Allowed results:

```js
{ kind: "transcript", text: "A complete transcript", complete: true }
{ kind: "no-speech" }
```

No extra metadata, partial/truncated/aborted result, empty transcript, malformed
Unicode or control characters is accepted. Transcript length is at most 4096
UTF-16 code units. No-speech is explicit, not inferred from an empty transcript.
A wrapper around an engine with a different native rate must perform its own
conversion before calling that engine; the bridge capture format remains fixed.

The module is loaded in the existing capture child on an explicit voice action,
not at extension discovery. The bridge retains recording consent, recorder close
checks, deadlines, IPC and draft-by-default delivery. `signal` allows cooperative
cancellation; terminating the capture child remains the fallback. Disposal must
release any resources created by the adapter. Out-of-process descendants require
adapter-owned cleanup; a module path is not an OS sandbox.

With no `sttAdapter`, the reference uses pinned local Whisper/Silero assets.
Its supported option is `language` (default `it`), checked against the selected
model's capabilities. Its asset, CPU and VAD checks are reference-specific.
The [configuration wizard](configuration.md#choose-existing-components-or-install-a-reference-configuration)
offers **English** (`{"language":"en"}`) and **Italian** (`{"language":"it"}`)
presets for reference Whisper, alongside advanced JSON editing. Choosing one
replaces only `sttOptions` after review and approval; it does not change TTS
options, detect or synchronize language, or download models. Without
`sttOptions` (or after **Clear**) the adapter still defaults to `it`. Custom STT
adapters get no Whisper presets. `en` is the STT code; reference Kokoro uses
`en-us`.

## TTS adapter contract

`ttsCommand` is a trusted executable, optionally with `ttsArgs`. It must implement
both synthesis and playback. It receives one bounded UTF-8 JSON request on stdin,
then EOF. Text is never interpolated into a shell command or placed in argv.

```json
{"text":"Hello","options":{"voice":"my-voice","language":"en-us"}}
```

Or a segmented request:

```json
{"segments":["First sentence.","Second sentence."],"options":{"language":"en-us"}}
```

`options` is omitted when not configured. One text is at most 4096 UTF-16 code
units; batches contain 1–16 segments of at most 512 units each. The entire JSON
request must fit within 32768 bytes. The child environment is deliberately
minimal; arbitrary parent environment variables and API keys are not forwarded.
An adapter needing credentials should use its own reviewed credential mechanism,
not assume access to the Pi environment. Settings options are displayed by the UI:
do not put secrets in them.

### Long ordinary voice replies

Ordinary voice-attributed finals of **4,097–65,536 UTF-16 code units** use ordered
segmented requests under these same wire limits. Short replies retain the single-
text path. Larger or invalid finals start no speech and remain available as full
conversation text; nothing is truncated or summarized. This does not change the optional reader's separate admission and resume rules.

The full reply and every batch payload, including configured options, are checked
before playback starts. Partitioned pieces preserve the source exactly, including
Unicode and formatting. Fitting combining/emoji clusters are kept together; a
cluster longer than the 512-unit wire bound can split at code-point boundaries.
Whitespace-only regions do not create empty spoken requests. Conversation text
is never rewritten.

One logical owner in the Pi process retains the audio channel for the whole
reply, including gaps with no live child. Only playback acknowledgements advance its spoken-segment
cursor. Each next batch also requires successful actual child close and a fresh
session/branch/context check; a `done` frame is not close proof. A parked reader
cannot interleave these batches. Settings may temporarily gate a next batch;
closing them wakes eligible work without clearing holds. In-session setup and
diagnostics remain blocked until the logical reply ends.

With the conversation editor focused, typing, F6, Esc, explicit cancellation or
a context change stops remaining ordinary speech, including a child-free gap. It does not acquire the
optional final-response reader's persistent resume behavior, and uncertain/failed playback
is not retried automatically. Unconfirmed closure still blocks competing audio
and capture; elapsed time or a kill request never releases ownership. Existing
per-child deadlines still apply (eight minutes): an admitted length is not a
guarantee that a slow backend completes in time. Such failures retain the full
conversation text without an automatic retry.

### Status protocol and closure

The adapter writes only these newline-delimited JSON status messages to stdout:

Single text, in order:

```json
{"type":"synthesizing"}
{"type":"speaking"}
{"type":"done"}
```

For batches, after the initial `synthesizing`, repeat `speaking` and
`segment-done` with consecutive zero-based indices, then emit `done`:

```json
{"type":"synthesizing"}
{"type":"speaking","index":0}
{"type":"segment-done","index":0}
{"type":"speaking","index":1}
{"type":"segment-done","index":1}
{"type":"done"}
```

Batch messages use this exact compact wire form, with no extra fields or spaces.
`segment-done` acknowledges completed playback, not just generated audio. A
failure may emit `{"type":"error"}`. Logs must not contaminate stdout. The bridge
bounds status output to 2048 code units and rejects invalid ordering, extra
metadata and unfinished messages. Success requires the final status **and**
actual child close with exit 0 and no signal. Ownership is retained until close,
including after cancellation or reload; a successful kill request is not proof
that playback has stopped. Adapters must terminate playback and clean up any
workers they create when terminated.

With no `ttsCommand`, the bundled Kokoro adapter is selected. It supports
`ttsOptions.voice` and `ttsOptions.language`; its defaults are `im_nicola` and
`it`. The [configuration wizard](configuration.md#choose-existing-components-or-install-a-reference-configuration)
offers **English (US) — Heart** (`en-us` / `af_heart`) and **Italian — Nicola**
(`it` / `im_nicola`) presets for reference Kokoro, alongside advanced JSON editing.
Choosing a preset changes only TTS options after review and approval, not STT
language or existing settings by default. The reference adapter supports only
`it`, `en-us` and `en-gb`; other languages require a compatible custom backend.
Non-Italian synthesis does not apply the Italian pronunciation lexicon.
The selected voice must exist in that adapter's pinned voice collection. Other
engines can expose different voices and options through their own adapter.

## Non-audio contract qualification (source checkout)

Run the focused conformance fixtures from a reviewed source checkout:

```powershell
node --test tests/backend-adapters.test.js tests/backend-selection.test.js tests/backend-bridge.test.js tests/tts-backend.test.js tests/tts-backend-spawn.test.js tests/tts-backend-oracle.test.js tests/response-speech.test.js
```

STT cases exercise a real harmless custom module with controlled PCM/recorder
fixtures: factory/transcription errors, cooperative abort, late results after
abort, disposal, exact no-speech shape and UTF-16/Unicode boundaries. Static
selection cases cover custom/custom and both mixed reference/custom choices
without requiring unselected models. Reference metadata/hash dependencies are
injected there to isolate selection; they are not real-model identity or
inference proof. Capture still needs the recorder runtime when STT is enabled.

The spawned TTS fixture is an actual disposable Node child, not a mocked process
or a real speech engine. It checks the bounded stdin JSON and EOF, literal argv,
minimal environment, single/segmented wire ordering, failure and cancellation,
and ownership until actual close. It produces no audio, contacts no service and
starts no descendants. Do not configure this intentionally adversarial test
fixture as your speech engine. Existing mocked lifecycle tests retain their
separate delayed/unconfirmed-stop coverage. Fixture validation failures have a
separate diagnostic signature and always fail the test; they are not accepted as
expected adapter errors. Isolated mutation checks verify that ignoring an error
frame, or breaking a fixture assertion, makes the conformance test fail. Only
copied temporary source is mutated, never the working product code.

Protocol conformance is not speech intelligibility, adapter credential handling,
service privacy or physical playback qualification. Reference setup, actual
resolved dependencies/licenses and human listening still require their own
consented acceptance. Use the complete [Windows regression gate](installation.md#reproducible-windows-development-gate)
for integrated host/artifact checks; these focused fixtures do not replace it.

## Diagnostics and security

`npm run doctor -- --no-audio` checks environment-bootstrap configuration and
static local prerequisites. It does not read an already running Pi session's
active settings. Mirror relevant settings through the documented environment
variables when checking that configuration. Custom backend files are checked
without importing or executing them; missing unselected reference assets are not
reported as required. A file-presence check does not prove backend compatibility,
credentials, inference quality or physical audio operation.

Adapters are trusted code running with the user's permissions. A custom backend
may send audio or text to a remote service; review its implementation, data
handling and credentials before enabling it. Local reference adapters do not
imply that every possible backend is local or private. The bridge neither installs
providers nor promises compatibility with engines lacking a matching wrapper.
