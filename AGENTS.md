# Pi VoiceBridge — repository instructions

## Product and scope

Pi VoiceBridge adds opt-in voice input and spoken replies to the Pi coding agent.
Its core workflow is **capture → review/edit an unsent draft → send → hear the
attributed reply**, with explicit cancellation and context safety.

- STT and TTS engines, voices and languages must remain replaceable. Whisper/Silero
  and Kokoro/Nicola/Italian are reference configurations, not product requirements.
- Windows x64 is the current capture/control qualification scope. Backend-neutral
  APIs do not imply Linux/macOS/ARM support.
- Keep code, UI, commands and project documentation in English. Speech content and
  language-specific resources may be multilingual. Public commands use `/voice`,
  `/voice-settings` and `/voice-bridge`, not the historical `/voce`.
- The intended distribution path is npm followed by `/voice-bridge config`.
  Check the current README for publication status; package preparation is not a release.

## Read the owning documentation

Start with [README.md](README.md) and the [documentation map](docs/README.md), then
the documents relevant to the change. The [tool index](scripts/README.md) and
[runtime directory guide](spike/README.md) distinguish active tools from retained
experiments without relocating shipped code.

- [Installation and verification](docs/installation.md): prerequisites, supported
  matrix, local registration, regression gate and retained package candidates.
- [Backend contracts](docs/backends.md): adapter interfaces, limits, trust and data flow.
- [Configuration](docs/configuration.md) and [settings](docs/voice-settings.md):
  consent, persistence, precedence, activation and recovery.
- [Reader](docs/voice-reader.md) and [steering](docs/voice-steering.md): optional
  workflow semantics; do not infer their behavior from ordinary voice replies.

Keep this file stable and concise. Detailed protocols, test matrices and evolving
work status belong in their owning documents, not duplicated here. Private evidence
may be absent from a fresh checkout; tracked tests must not depend on it.

## Architecture and change boundaries

| Area | Responsibility |
| --- | --- |
| `voice-review.ts` | Pi extension entry, commands/events, capture/delivery orchestration and audio-mode coordination. |
| `spike/stt-*.mjs` | Capture child, PCM/result validation, STT adapter and reference implementation. |
| `spike/response-speech.mjs`, reply trackers, reader/final modules | Speech process protocol, attribution, queues and playback acknowledgements. |
| `spike/voice-settings*.mjs`, `runtime-config.mjs`, `backend-config.mjs` | Settings storage/UI, resolution and backend configuration. |
| `spike/voice-config-ui.mjs`, `voice-setup*.mjs`, diagnostic/doctor modules | Consent-first setup, process ownership and static diagnosis. |
| `spike/kokoro-speak.py`, `kokoro_pronunciation.py`, `resources/pronunciation/` | Reference TTS, speech-only normalization and pronunciation resources. |
| `spike/voice-control-*`, `voice-hotkey.mjs`, `voice-launcher.cs` | Optional Windows native remote control; not required for F6/F7. |
| `tests/`, `scripts/verify-windows.mjs` | Mocked/real-child regressions, real Pi API probes and the integrated non-audio gate. |

Despite its name, `spike/` contains shipped runtime code. Do not mass-rename or
replace it as cleanup. Prefer narrow fixes with characterized behavior over a
framework migration or broad rewrite. `voice-review.ts` is a shared write hotspot:
serialize overlapping changes and assign explicit paths to parallel writers.

The package mixes `.mjs`, CommonJS `.js` tests, a directly loaded TypeScript entry,
Python and optional C#. There is no general npm build/typecheck script. Do not add
`"type": "module"` merely to silence Node's known typeless-module warning.
Pi supplies its SDK/TUI peers; do not bundle a private host copy in the artifact.

## Runtime invariants

- Capture, setup/downloads, playback and provider submission have distinct effects
  and permission boundaries. Loading the extension or opening settings must not
  start recording, install engines or play a test. Never drive an existing user's
  audio/session/UI to verify a code change without the applicable permission.
- Preserve draft-by-default and optional auto-send, steering, reader and remote
  control. Do not silently broaden which messages are spoken. In particular,
  fixing TTS-only configuration is not permission to read every final response.
  Saved reader/control permission does not select a process: require raw
  `--voice-reader on` / `--voice-control on` respectively; saved OFF wins.
  Reader selection lasts through in-process conversation changes, but queued
  session/branch provenance does not change. There is no in-session reader toggle.
- Keep ownership until actual closure. A kill request, timeout or protocol `done`
  frame is not proof of child or descendant termination. Prevent capture/playback
  overlap, late starts and reuse after an unconfirmed stop.
- Check session/branch/editor freshness before delivering text. Do not overwrite
  existing edits, submit twice, retry an uncertain send or discard local work merely
  because an unrelated remote-control component failed.
- Preserve the original conversation text. Any speech-only transformation must be
  deliberate and tested; no silent truncation or summarization. Reader progress
  acknowledges completed playback, not merely synthesis.
- Preserve strict adapter validation, shell-free invocation, bounded IPC/output,
  environment filtering and explicit failure. Never silently fall back to another
  engine. Trusted adapters still run with user permissions; directories and venvs
  are not OS sandboxes.
- Settings are user-scoped through Pi's agent directory, not per-project by default.
  Persisted values override CLI/environment bootstrap values. Keep saved, desired
  and active states distinct, along with conflict-aware atomic writes and dormant
  configuration semantics. Options/argv are not credential storage.
- Preference activation and code adoption are different. Changed `.mjs` code needs
  a fresh Pi process under the qualified loader; `/reload` is not reliable code
  replacement. Never restart a live process automatically.

## Verification

Use the existing test seams; default to hardware-free fixtures. For a defect,
first demonstrate the failing **desired behavior**, then fix it and preserve its
negative controls. A historical probe that asserts a bug's presence is not a green
correctness gate. Keep test oracles independent of implementation assumptions.

Focused example, from the repository root:

```powershell
node --test tests/response-speech.test.js tests/voice-settings.test.js
```

The complete supported non-audio gate is:

```powershell
node scripts/verify-windows.mjs
$gateExit = $LASTEXITCODE
if ($gateExit -ne 0) { throw "VoiceBridge gate failed: $gateExit" }
```

First prepare the exact reviewed tool versions and absolute `PI_VOICE_PI_ROOT`,
`PI_VOICE_TEST_PYTHON` and `NPM_CLI_JS` values documented in
[installation.md](docs/installation.md#reproducible-windows-development-gate).
Missing prerequisites are a blocker, not permission to download or repair them.
The gate runs both Node suites, Python tests, all real Pi API probes and offline npm
pack/install/loader checks with isolated profiles. For focused host-dependent tests,
set the documented host root too; never infer the user's global npm installation.

- Preserve each check's native exit status, failures, warnings and skips. A pipeline's
  last formatter or a summary file alone does not establish the check's success.
- Run relevant focused checks after edits and the integrated gate on the combined
  implementation. Documentation-only changes need link/content checks, not audio.
- Keep unit/contracts, real Pi API, package lifecycle, native control, provisioning,
  physical audio and human usability as separate qualification tiers. Static doctor
  success does not prove inference, a compatible adapter or a working device.
- `npm run smoke:stt -- --help` is effect-free; an actual STT smoke requires explicit
  user audio/expected text and reviewed converter/runtime/model paths, and runs real
  inference. See the [tool guide](scripts/README.md#explicit-stt-smoke).
  `npm run smoke:tts` is a separate playback smoke. F6 and `/voice` initiate capture. None belongs to the
  routine non-audio regression gate; inspect behavior and obtain applicable consent.
- Real model/runtime downloads, inference, microphone/playback and Pi provider calls
  require their own scope. Local speech processing does not make provider submission local.

## Packaging, evidence and delivery

- `package.json` has an explicit file allowlist. Include any required new runtime
  module and verify the actual npm artifact; never distribute the whole checkout.
- Use the retained-candidate commands in
  [installation.md](docs/installation.md#retained-package-candidate-source-checkout)
  when qualifying specific release bytes. Any shipped-byte change requires affected
  requalification; do not transfer old candidate results to a new archive silently.
- `.local-test/`, `.cache/`, `dist/` and `docs/evidence/` hold local/generated/private
  material. Do not force-add them or rely on ignored probes in tracked tests.
  Keep raw audio, transcripts, credentials, machine configuration and personal logs
  out of source control and npm packages. Review evidence before sharing it.
- Preserve unrelated untracked proposals/scripts. Record ownership before editing;
  do not clean, stash or stage them as part of a scoped implementation.
- Consult the applicable Git workflow policy. The integration target is `main`,
  tracking `origin/main`; use one short-lived branch per change. Commit, push, PR,
  merge, tag, publish and visibility changes each need explicit authorization; this
  file, a plan, a board card, a passing test or a branch name grants none.
- Planned work, decisions and status live in the maintainer's private GitHub Project
  [Pi VoiceBridge · Roadmap and verification](https://github.com/users/AtomHeartFylus/projects/2),
  linked to this repository. Cite card IDs (e.g. `RD1`) in handoffs. A card's
  Approval field names a permission still to obtain, not one granted. Without access,
  open an issue. [Verification follow-ups](docs/verification-followups.md) remains
  the in-repo record of audit follow-ups.
- Before distributing third-party engines, weights or voices, review
  [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). The bridge's MIT license and model
  hashes do not establish third-party license clearance or publisher authenticity.
- Handoff reports must name changed files, source/artifact identity, exact commands
  and native exits, omitted checks and remaining risks. Distinguish implemented,
  tested, integrated and published. A worker's completion report still needs review.
