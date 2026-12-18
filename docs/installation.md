# Installation on another machine

## Scope and prerequisites

VoiceBridge connects Pi to replaceable STT and TTS backends; it does not require a
specific voice or language. Capture and control qualification targets
Windows x64. [Configure alternative backends and read their contracts](backends.md)
before preparing their runtimes: an alternative backend that does not use Whisper,
Kokoro or Python does not require them. The local recorder remains a prerequisite
for the Windows capture path regardless of the STT engine.

The STT/Kokoro sections below describe **the reference configuration**, not a
universal requirement. Current non-audio development target matrix: Windows x64,
Node 24.18.0, npm 11.16.0, Pi 1.10.0 and Python 3.13.18 x64 (reference and
tests only; custom engines may not need Python). Linux/macOS/ARM are not qualified. Pi must
already be installed: the package declares Pi as a host-provided peer and does not
install a copy. A terminal with F6/F7 available and, for audio use, a microphone
and speakers are needed. Loading the extension is not a physical device test.

## Load a local checkout for development

A reviewed local checkout or extracted archive directory is one installation
route. Keep it at a stable path and use one VoiceBridge source per session.
Registration does not install separate engines or models.

VoiceBridge exposes `voice-review.ts` through `package.json`/`pi.extensions`.
From a target project, with the source directory already available at a stable path:

```powershell
pi -e <source-directory>
# Or install persistently in this project only:
pi install <source-directory> --local --approve
```

The path is a local directory, not an installed copy: do not move it after
registration. Use `pi list` to identify the exact source and registration. Use
`pi remove <source> --local` for project scope; omit `--local` for personal scope.
Removing a registration does not delete VoiceBridge user preferences or separately
installed assets, and does not stop the runtime already loaded in a Pi process.
Source-switch and registry lifecycle require their own approved profile and
registry tests; a pack/install/loader receipt does not replace them.
`-e` loads the extension for one invocation without persisting its registration;
it does not disable saved VoiceBridge preferences. `--approve` grants trust for
the project operation: review the source and project configuration first.
The `pi-coding-agent` and `pi-tui` peers are supplied by the Pi host and must not
be bundled in the package. Development dependencies are not needed to load the
extension; the selected backends' runtime dependencies are prepared separately.

`/voice-bridge config` opens guided setup; `/voice-settings` opens advanced
persistent settings, separate from core `/settings`: see
[scope and precedence](voice-settings.md). Saved values override CLI bootstrap
flags: `--voice-tts off` alone does not override a saved TTS choice. Opening the
menu neither starts audio nor saves changes. Commands are `/voice` and its
`cancel`, `pause`, `resume`, and `status` subcommands, plus `/voice-settings`.
Typing or selecting a suggestion does not authorize the microphone: executing
`/voice` is a separate action.

Follow the [review-first journey](../README.md#quick-start), including explicit
preference activation before F6, then inspect/edit the draft and send once.

To adopt changed `.mjs` code, start a new Pi process chosen by the user; `/reload`
does not guarantee those modules are refreshed. Preference reload with unchanged
code is a separate operation described in the settings guide.

If working from a source archive, extract the `.tgz` with `tar -xzf` into a stable
directory before loading it. Use the extracted directory containing `package.json`
and `voice-review.ts` as `<source-directory>` above. Do not pass the `.tgz` directly
to `pi install`: a local Pi source is a directory or extension file.

## Install from npm

The npm registry route and the pinned Git source route are:

```bash
pi install npm:pi-voice-bridge
pi install git:github.com/AtomHeartFylus/pi-voice-bridge@v0.1.5
```

For version 0.1.5, Git tag `v0.1.5` and npm must use identical bytes for the
54 packaged files. A Git checkout also includes repository-only development files.
Pre-release qualification is scoped to offline archive installation and the real Pi
loader; Git source CLI qualification is scoped to a local mirror, not GitHub transport.
Public-registry installation, update and removal are outside that gate and need
their own qualification.

Inside Pi, `/voice-bridge config` configures existing backend paths or presents a
reference installation plan for explicit review and approval. The [wizard guide](configuration.md)
describes validation, saving, activation and cancellation. Package registration
installs no engines/models and starts no audio; prepare prerequisites separately.
The manual reference setup below is also available for advanced configuration.
Registry lifecycle operations require their own approved profile and tests.

## STT reference: Whisper + Silero (explicit downloads)

Before installing, review sources, licenses and budget: STT models are approximately
833 MB, Kokoro approximately 354 MB, excluding dependencies and expanded space.
No setup runs automatically. Do not copy personal virtualenvs or binaries.

The `scripts/stt-runtime/package.json` manifest contains the six Windows packages
pinned to registry versions, without `file:.cache/...`. Copy it as `package.json`
into a user-selected private runtime directory, then, only after consent:

```powershell
npm install --prefix <runtime-stt> --ignore-scripts --no-audit --no-fund
```

Do not enable lifecycle/build scripts as a fallback. The Koffi prebuilt is explicit.
Keep the generated lock and npm integrity values for that installation; pinned
versions do not replace tarball verification. The Visual C++ x64 Runtime required by
the binaries must already be available (the STT prebuilt requires at least 14.40);
installing it is a separate operation, not automatic.

Acquire these two files in a dedicated STT model directory; check **size and
SHA-256** before use:

| File | Bytes | SHA-256 |
| --- | ---: | --- |
| whisper-medium-Q8_0.gguf | 831538144 | 09e6a65e7de377aa5b10bae24608bc6f8ca2ed04b3993ef10d4a02bcd9a82adf |
| silero-vad-v6.2-F32.gguf | 1241056 | 0d871a800c420fdd5d1b17a3aea4296d1c39608f0ff4a9295eb76457eb1c88e6 |

Pinned sources:
- https://huggingface.co/handy-computer/whisper-medium-gguf/resolve/ec78f06fded51aa82cde751678b78f76f78c8b7f/whisper-medium-Q8_0.gguf
- https://huggingface.co/handy-computer/silero-vad-v6.2-gguf/resolve/97bbd75179f535e4708bccdf61e9278b8b60dfc7/silero-vad-v6.2-F32.gguf

A distributor checksum verifies identity/consistency with that source, not an
independent signature or license authorization.

## TTS reference: Kokoro (Nicola/Italian as local default)

Create a new Python 3.13 x64 venv **inside the chosen Kokoro directory**: the
security check requires the eSpeak DLL and data to be contained under that
directory. Do not use a global eSpeak. After consent to downloads, install only
wheels in that venv for the baseline versions:

```powershell
py -3.13 -m venv <kokoro>/venv-py313
& <kokoro>/venv-py313/Scripts/python.exe -m pip install --only-binary=:all: kokoro-onnx==0.6.1 espeakng-loader==0.2.4 numpy==2.4.6 onnxruntime==1.32.0 phonemizer==3.6.0
```

This recipe pins direct dependencies; it is not a certified transitive lock for
every machine. Keep freeze output/artifacts and verify local compatibility; stop
if builds, new native libraries or global changes are needed. Do not install GPU
extras, Torch or additional audio backends as a fallback.

Place the release files in `<kokoro>/models`:
https://github.com/thewh1teagle/kokoro-onnx/releases/tag/model-files-v1.1
(download base: `https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.1/`):

| File | Bytes | SHA-256 |
| --- | ---: | --- |
| kokoro-v1.0.onnx | 325505369 | beb0d1848dee9a49da392cc3df26958d46cfa35d321edf434f52949153f0df3a |
| voices-v1.0.bin | 28214398 | bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d |

This recipe pins model v1.0: do not replace it with v1.1-zh without adapting the
implementation and checks. The reference uses CPU; local defaults are language
`it` and voice `im_nicola`, not bridge constraints. The current Kokoro adapter
accepts `it`, `en-us` and `en-gb`; select a voice from its pinned model collection.
The runtime checks that the voice exists; quality requires listening. Read the
[third-party notices](../THIRD_PARTY_NOTICES.md), including the GPL obligations
for phonemization: VoiceBridge's MIT license does not cover these assets.

## Path configuration

Set only in the Pi process environment (PowerShell; absolute paths):

```powershell
$env:PI_VOICE_STT_RUNTIME = 'D:/VoiceBridge/stt-runtime'
$env:PI_VOICE_STT_MODELS = 'D:/VoiceBridge/stt-models'
$env:PI_VOICE_KOKORO_DIR = 'D:/VoiceBridge/kokoro'
$env:PI_VOICE_PYTHON = 'D:/VoiceBridge/kokoro/venv-py313/Scripts/python.exe'
node ./scripts/doctor.js --no-audio
pi -e . --voice-tts off
```

Run from the VoiceBridge source directory. Without environment variables, the
defaults look for `node_modules` at the package root, `.cache/stt/models`,
`.cache/kokoro/venv-py313/Scripts/python.exe` and Kokoro models under
`.cache/kokoro/models`. These runtime assets must be prepared separately. Doctor
checks **environment-bootstrap configuration**, not saved preferences or another
Pi process's active runtime. Select directions explicitly with `--stt on|off` and
`--tts on|off`; both default to `on`, independently. For example:

```powershell
# Existing custom TTS or reference TTS; no recorder or STT assets required:
node scripts/doctor.js --no-audio --stt off --tts on
# STT only; no Python or Kokoro assets required:
node scripts/doctor.js --no-audio --stt on --tts off
# Schema check only, with both directions disabled:
node scripts/doctor.js --no-audio --stt off --tts off
```

Disabled directions report `NOT REQUIRED` and do not require their files, models
or runtime modules. Provided configuration must still be schema-valid while
disabled: malformed JSON/options/paths remain errors. A valid dormant `ttsArgs`
draft without a command is accepted only with TTS off and excluded from the
runtime environment; enabling TTS requires a selected command. Selectors affect
this diagnostic only; they do not save or activate settings. The wizard uses the
same static check service for its selected preview.

Inside Pi, `/voice-bridge doctor` instead inspects that session's own active
snapshot, separately displaying captured saved preferences, resolved desired
configuration and pending activation. See [in-session diagnostics](configuration.md#inspect-configuration-without-applying-it).
It never substitutes desired settings for an unavailable active runtime or
activates preferences as part of diagnosis.

Doctor neither records nor plays audio, imports custom/native modules, nor runs
an executable. `NOT CHECKED` explicitly covers inference, custom protocol and
physical audio: file presence is not adapter conformance. Static checks do not
prove inference or audio on a new machine. The optional remote-control host is not checked and is reported as
`NOT CHECKED`; to require it after building, use
`node ./scripts/doctor.js --no-audio --require-control-host`. Do not bypass a
prerequisite failure by disabling hashes.

## Reproducible Windows development gate

The required local non-audio target matrix is **Windows x64, Node 24.18.0, npm
11.16.0, Pi 1.10.0 and Python 3.13.18 x64**. This names the tools for qualification,
not a completed result for arbitrary package bytes. Other combinations are not
implicitly supported by Pi's `*` peer convention. These tests depend on Pi
internal APIs; all real-host probes must pass when qualifying another version.
The gate admits exactly the Pi versions in `ADMITTED_PI_VERSIONS` in
`scripts/verify-windows.mjs` (a source-checkout tool, not shipped in the npm package):
currently 1.6.0, 1.6.1, 1.7.0 and 1.10.0. Admission alone is not a host-specific candidate qualification;
add a version only after all real-host probes and the complete gate pass on it.
Pi 1.7.0 was the target through VoiceBridge 0.1.4. Pi 1.6.0 and 1.6.1 have not been
reverified with the current dependency-layout harness. Earlier Pi 1.6.x receipts stay
historical; each identified archive needs its own receipts for the stated host.
The fast host-free job alone does not replace this complete gate.

Prepare trusted prerequisites separately: Node/npm from the official Node
installation, the reviewed `@earendil-works/pi-coding-agent@1.10.0` package from
npm, a reviewed CPython 3.13.18 x64 build (or the previously reviewed reference
venv), and an existing trusted Git executable for the
retained-candidate host test. Preserve installer/package integrity records.
The gate does not download, install or repair missing prerequisites. A direct
Python dependency pin is not a transitive lock; clean provisioning is a separate
qualification tier.

From a reviewed source checkout, set **absolute paths** in PowerShell:

```powershell
$env:PI_VOICE_PI_ROOT = 'C:\\reviewed tools\\pi-package'
$env:PI_VOICE_TEST_PYTHON = 'C:\\reviewed tools\\python313\\python.exe'
$env:NPM_CLI_JS = 'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js'
$env:PI_VOICE_TEST_GIT = 'C:\\Program Files\\Git\\cmd\\git.exe'
# For hoisted dependencies, explicitly select the containing reviewed tree.
# Pi's managed installer uses this layout, e.g. <agent-dir>\install\releases\1.10.0:
# $env:PI_VOICE_PI_INSTALL_ROOT = 'C:\\reviewed tools\\pi-installation'
# $env:PI_VOICE_PI_ROOT = Join-Path $env:PI_VOICE_PI_INSTALL_ROOT 'node_modules\\@earendil-works\\pi-coding-agent'
# Otherwise leave PI_VOICE_PI_INSTALL_ROOT unset for a self-contained package.
# Optional parent for retained evidence; each run creates a new directory:
$env:PI_VOICE_TEST_OUTPUT = 'C:\\qualification\\voicebridge'
node scripts/verify-windows.mjs
$gateExit = $LASTEXITCODE
if ($gateExit -ne 0) { throw "VoiceBridge gate failed: $gateExit" }
```

For the currently verified host-free check, run `npm test` on **Windows x64
with Node 24.18.0**; no dependency installation is needed. The suite includes CLI
validation tests tied to that exact gate platform/version. `scripts/run-tests.mjs`
partitions the complete top-level Node test
set: only `*.host.test.*` runs under `npm run test:host`. Host tests require an
absolute `PI_VOICE_PI_ROOT`, trusted npm and Git for retained-candidate creation; missing prerequisites are errors, not
silent skips. Real-host cases are separated from their neighboring fixture tests
so the latter remain in the host-free suite.

The full gate has seven stages: both Node suites, Python discovery, three real Pi API
probes and offline package/loader smoke.

**GitHub Actions.** The `hermetic` job runs the host-free suite and
`npm pack --dry-run --ignore-scripts` on pushes, pull requests and manual runs.
On pull requests, pushes to `main` and manual runs, the independent `windows-gate`
job also runs the seven-stage gate on a Windows x64 runner. The workflow prepares
its tools online, separately from the gate:

- Node 24.18.0 supplies the bundled npm CLI. Git comes from the runner image.
- The workflow checks the pinned Windows CPython archive from Astral's
  `python-build-standalone` against its SHA-256 before extraction. No speech
  engine or Python package installation is needed for discovery.
- The private CI-only manifest and lockfile in `.github/ci/pi-host/` pin Pi 1.10.0
  and its dependencies. The job copies both into a fresh runner directory and
  uses `npm ci` there with lifecycle scripts and bin links disabled. Do not install
  these dependencies in the extension root or ship them with VoiceBridge.

The CI wrapper groups stage logs and rejects empty, skipped or unrecognized
Node and Python suite summaries. Review counts and warnings as well. A successful
run covers the checkout and its temporary package, not a separately packed release
candidate, live provider, physical audio or public registry installation.

The runner requires an existing reviewed Pi installation. By default,
`PI_VOICE_PI_ROOT` is both the selected package and the self-contained copy root.
If dependencies are hoisted, explicitly set `PI_VOICE_PI_INSTALL_ROOT` to a bounded
reviewed installation directory containing that package and all its dependencies.
The selected package and resolved TUI dependency must remain inside this scope;
no global installation is inferred. This scope is a trusted-input choice, not an
OS sandbox, and must not be a broad directory of unrelated user data.

The runner copies the entire chosen scope into a temporary **non-default path
containing spaces**, remaps the selected package's relative path into that copy,
compares every regular file's SHA-256 with the source before/after copying, and
rejects links/reparse points. `host-copy.json` retains the scope, selected-package
mapping and byte comparison. The API probes resolve TUI from that selected host,
not from a hardcoded package-local dependency path. It then
runs `npm test`, `npm run test:host`, Python unittest discovery, the steering,
configuration and workflow API probes, and the real offline npm pack/install/loader
smoke. The workflow probe drives Pi's extension runner, in-memory session,
terminal input dispatcher and editor without opening a terminal. It connects
shortcuts to the editor in the test harness and simulates capture, playback and
agent events. It checks draft ownership, cancellation, reply attribution and
reader behavior, not CLI shortcut wiring, provider submission or audible output.
The API probes run from an isolated project; the source-based unit suites run
from the checkout. Agent/home/AppData/npm profiles are temporary. The environment
is constructed from an allowlist, excluding inherited backend settings, provider
credentials, Node injection flags and Python search paths. The trusted absolute
`PI_VOICE_TEST_GIT` is explicitly forwarded and recorded in `environment.json`;
the ambient PATH is not forwarded. The pack consumer
uses no registry or lifecycle scripts. No real user registration is modified.
On normal completion and handled failures the runner attempts to remove its
temporary profiles and host copy; logs, native exit codes, versions
and the host-copy manifest remain in the output directory (default
`.local-test/windows-regression/run-*`). These local receipts can contain machine
paths; inspect them before sharing. Hash comparison proves byte consistency with
the chosen host, **not** independent upstream trust or signatures.

The runner stops at the first failed process and retains its own native exit
code; spawn failure/timeout is nonzero and unverified, never a skip or pass. Check
logs for test counts, warnings and skips: no unexplained skip or count reduction
is accepted. Forced termination can leave temporary files behind; a process
timeout or direct-child close does not prove descendant termination. This runner
is not a process-tree containment mechanism or an OS sandbox. If termination is
uncertain, stop the affected tree explicitly with OS tools before retry or manual
cleanup; do not treat an exit code as proof that all descendants stopped.
Missing/relative/invalid `PI_VOICE_PI_ROOT` fails with an actionable
error; tests never fall back to the user's global npm layout. For a focused run,
set the selected package and, for hoisted dependencies, the same explicit reviewed
installation scope, then use `node --test tests/host-resolution.test.js` or invoke
a probe directly: `node tests/voice-steering-pi-api.mjs`,
`node tests/voice-config-pi-api.mjs` or `node tests/voice-workflow-pi-api.mjs`.

Keep evidence tiers separate: unit tests; real-host integration; artifact
pack/install/loader; optional native transport (commands below); and human
TUI/provisioning/physical audio. The non-audio gate proves neither clean reference
setup nor actual microphone, playback, inference, terminal rendering, public npm
installation or native control qualification. Those require their own consent
and evidence.

## Retained package candidate (source checkout)

The ordinary `node tests/npm-package-smoke.mjs` still creates a temporary npm
pack, installs it offline without lifecycle scripts or host peers, checks the
complete installed file set/bytes and exercises Pi's loader. That temporary
archive is deleted; it is not a retained release-candidate identity.

To qualify and keep **one specific archive**, use the same reviewed Node/npm/Pi
host prerequisites and `PI_VOICE_PI_ROOT`/`NPM_CLI_JS` from the development gate.
Candidate creation needs Git with an obtainable HEAD and tracked status; set the
trusted absolute `PI_VOICE_TEST_GIT` as above, or omit it to use `git` on PATH:

```powershell
$parent = Join-Path (Get-Location).Path '.local-test/package-candidates'
New-Item -ItemType Directory -Force $parent | Out-Null
$candidate = Join-Path $parent ([guid]::NewGuid().ToString())
node tests/npm-package-smoke.mjs --candidate-dir $candidate
if ($LASTEXITCODE -ne 0) { throw 'Candidate qualification failed; retain it for inspection.' }
$record = Get-Content -Raw (Join-Path $candidate 'candidate.json') | ConvertFrom-Json
$archive = Join-Path $candidate $record.artifact.filename
node tests/npm-package-smoke.mjs --tarball $archive --manifest (Join-Path $candidate 'candidate.json')
if ($LASTEXITCODE -ne 0) { throw 'Exact retained-archive qualification failed.' }
```

The candidate directory must be **new and absolute**, with an existing parent;
existing directories are never reused or overwritten. Candidate mode packs once
and retains the `.tgz`, npm descriptor, versioned content manifest and result
receipt. Failed candidate directories are also retained, not silently repaired.
The manifest records archive size/SHA-256, package identity, exact shipped file
paths/sizes/hashes and a Git revision and tracked-dirty state. Missing Git,
invalid revision or unavailable status fails before creating the candidate directory
or packing; tracked-dirty is allowed. Ordinary temporary mode remains best effort
and can record null source values; tarball replay does not query Git and accepts
legacy nullable source metadata. It is a
shipped-file content snapshot, not proof that an entire dirty working tree equals
HEAD. Historical untracked files, tests, caches and private evidence are not
bundled; retain the metadata outside the package.

Tarball mode **never packs or repacks**. It verifies a byte-for-byte copied input
archive against the recorded size/hash, installs those owned copy bytes offline,
and compares the complete installed file set and hashes with the frozen
manifest, **not the live checkout**. Only then does it exercise the real Pi
loader. `SMOKE_RECEIPT` records the actual npm subcommands/statuses, allowing zero
pack calls in tarball mode to be checked. Unknown, duplicate, incomplete, relative
or incompatible arguments fail before packing.

Review the archive **and manifest together**: matching hashes establish the
stated consistency comparison, not independent authenticity, signatures or legal
clearance. This tool runs reviewed project code with user permissions; it is not
an untrusted-archive sandbox. Keep local path/source metadata private unless
reviewed for sharing. A future change in shipped bytes invalidates that candidate
identity and requires relevant requalification.

This automated slice does **not** register a package in Pi, launch a live user
session, perform an actual upgrade/removal, qualify native TUI/audio, download
engines or publish to npm. Actual installation, source-switch and removal acceptance remain separate
approved operations; real provisioning and listening
require separate environment/device and network/audio consent.

## Optional Windows remote control

This is not needed for F6/F7. It requires Windows .NET Framework x64 with the local
compiler `%SystemRoot%/Microsoft.NET/Framework64/v4.0.30319/csc.exe`. If missing,
stop: no toolchain installation is automatic. In the VoiceBridge source directory:

```powershell
node scripts/build-voice-control.mjs
node scripts/build-voice-launchers.mjs
```

The builders write only their own marked directories under `.cache`. Do not copy
prebuilt executables: launchers embed absolute paths to Node and
`spike/voice-hotkey.mjs`, so rebuild them after every move. Manually assign
`.cache/voice-control-launchers/voice-toggle.exe` and `voice-cancel.exe` to the
desired application shortcuts using your preferred keyboard, mouse or automation
software; no specific hardware or key assignment is required. Start **only** the
intended Pi process with `--voice-control on`. The flag explicitly selects this
session and bootstraps remote permission; a saved `remoteControlEnabled: false`
still overrides it. Saved permission ON without the flag starts no receiver in
other processes. Launchers start/stop or cancel capture in the selected session,
not whichever window is focused. No persona or coordination extension is needed.
Only one receiver can own the per-user endpoint; confirm the old receiver has
closed before selecting a different session.
The default host is `.cache/voice-control-native/voice-control-host.exe`,
configurable with `PI_VOICE_CONTROL_HOST` if needed. Do not expose this control on
the network.

## Operational safety and limits

The distributed code contains no audio, cache, models, native dependencies, user
configuration, secrets or personal evidence. A Pi extension nevertheless executes
code with the user's permissions; venvs/directories are not OS sandboxes.
Transcribed text sent to Pi follows the provider configured by the Pi user.

Auto-send, remote control and the final-response reader are initially off. For a
first session without reading, use `--voice-tts off`, subject to saved preferences
taking precedence; do not press F6 or execute `/voice` unless you intend to
authorize the microphone. `--voice-auto-send on` is a separate opt-in; the default
is a draft for review. With the reader disabled, TTS covers eligible final replies
attributed to the voice flow, not arbitrary typed replies or extension messages.
The separate opt-in [`--voice-reader on`](voice-reader.md) mode reads eligible
assistant finals in the current session/branch, including typed and steering
replies, with an ordered queue and resumption after capture. Thinking, tool and
custom-message content remain excluded; capture and send guards do not change.
Old persona-scoped flags/settings do not enable these generic modes; follow the
[explicit upgrade path](voice-settings.md#upgrading-legacy-optional-modes).

The reference Kokoro adapter uses the [pronunciation lexicon](../resources/pronunciation/README.md),
whose entries are technical candidates, not listening approval. The adapter rereads
its lexicon JSON at the start of each synthesis in a new Python process. A
lexicon-only edit to the active package copy applies on the next synthesis, does
not change an already started synthesis and does not require `/reload`. To update
runtime code or the package location, start a **new Pi process chosen by the user**:
`/reload` does not guarantee renewal of already loaded ESM dependencies. Setup
performs no restart/reload.
