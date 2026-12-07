# Runtime modules and retained development experiments

The directory name is historical: **most files here are shipped production runtime**.
Do not treat everything under `spike/` as disposable. The exact distributed file
set is declared by [package.json](../package.json); the Pi entry point remains
`voice-review.ts` at the repository root.

## Shipped runtime areas

- `stt-*` and `start-cue.mjs`: capture, STT contracts and reference recognition.
- `response-speech.mjs`, reply trackers, reader/final and steering modules: playback,
  attribution, queueing and Pi lifecycle integration.
- `voice-activity-widget.mjs`: theme-neutral, state-driven activity rendering in Pi's
  existing widget area; no audio telemetry or device access.
- Runtime/backend/settings/config/setup/diagnostic modules: configuration, approved
  setup, static checks and safe resource ownership.
- `kokoro-speak.py` and `kokoro_pronunciation.py`: reference synthesis/playback and
  import-pure speech-only pronunciation processing; no private evidence-generation entry point.
- Control contract/IPC/hotkey and C# host/launcher sources: optional Windows control.

See [repository instructions](../AGENTS.md) for architecture and invariants, and
[backend contracts](../docs/backends.md) before changing an adapter. A future code
layout migration is a separate tested change, not part of the documentation cleanup.

## Source-only smoke paths retained deliberately

| Files | Why they remain | Important limits |
| --- | --- | --- |
| `smoke-tts.js`, `tts.js`, `speech.ps1` | Older Windows speech path used by `npm run smoke:tts` and its regression tests. | Separate from the current reference Kokoro adapter; can play audio when explicitly enabled. Not in the runtime package allowlist. |
| `stt-smoke.mjs` | Used by `npm run smoke:stt`; tests also import its guarded exports. | Loads real reference models only with explicit user-supplied audio, expected text and converter/runtime/model configuration. See the [tool guide](../scripts/README.md#explicit-stt-smoke). Not part of routine unit tests or setup. |

These files are not silently retired just because another runtime exists. Removing
them requires an explicit decision about their development purpose and coordinated
changes to the npm commands, dependent tests and documentation. Use the documented
non-audio regression gate for routine verification instead.

Historical one-off probes and model-preparation scripts have a separate local
archive when present under `docs/evidence/archive/legacy-material-2026-11-25/`.
Archived code must not be executed from its relocated directory: original relative
paths and historical consent are not current execution authority.
