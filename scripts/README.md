# Developer tools

These are source-checkout tools, not a general-purpose installer. Use the
[installation and verification guide](../docs/installation.md) for prerequisites,
reviewed tool paths and the qualified Windows matrix. Do not execute a tool merely
to discover what it does.

| Tool | Purpose and effects |
| --- | --- |
| `doctor.js` | Static environment-bootstrap diagnosis; no adapter execution, inference or audio. Inside Pi, `/voice-bridge doctor` instead inspects that session's active snapshot. |
| `verify-windows.mjs` | Integrated non-audio regression gate. Uses reviewed existing tools, temporary isolated profiles and an alternate Pi host copy; retains local receipts. Does not install missing prerequisites. |
| `run-tests.mjs` | Complete, disjoint Node test selection: host-free `npm test` and real-host `npm run test:host`. Missing host prerequisites fail rather than silently skipping tests. |
| `build-voice-control.mjs` | Builds the optional Windows control host with the existing local compiler; writes its marked `.cache/` output. Not required for F6/F7. |
| `build-voice-launchers.mjs` | Builds optional launchers containing absolute local paths. Rebuild deliberately after moving their referenced runtime; do not copy executables between machines. |
| `smoke-voice-control.mjs` | Optional native transport qualification using a distinct probe endpoint and fake capture/Pi boundaries. Starts real native processes but no microphone or speech playback; requires the reviewed control host. Keep it separate from ordinary unit tests. |
| `stt-runtime/package.json` | Reference Windows STT runtime dependency manifest, not the bridge's package manifest. Installing those dependencies is a separate approved setup operation. |

The full gate runs both Node suites before Python, three Pi API probes
(steering, configuration and voice workflow) and offline package/loader checks
(seven stages). The [GitHub workflow](../.github/workflows/checks.yml) runs a
separate fast host-free check and invokes this same gate on pull requests, pushes
to `main` and manual runs. See the
[gate guide](../docs/installation.md#reproducible-windows-development-gate) for
prerequisites, CI tool preparation and limits.

The native transport smoke remains in place because the project's qualification
workflow still uses it, regardless of whether it has been committed yet.

Speech/model smoke commands live under [`spike/`](../spike/README.md); their real
inference/playback effects differ from the non-audio gate. Packaging and real-Pi
API checks live under `tests/` and are documented in the installation guide.

## English setup on a retained package

Use the [retained candidate procedure](../docs/installation.md#retained-package-candidate-source-checkout)
and its reviewed tool paths. With `$archive` and `$candidate` from that procedure,
replay the **same reviewed bytes**, not a new pack:

```powershell
node tests/npm-package-smoke.mjs --tarball $archive --manifest (Join-Path $candidate 'candidate.json') --english-setup
if ($LASTEXITCODE -ne 0) { throw 'Packaged English setup check failed.' }
```

This optional check runs after offline installation, file verification and the
normal Pi loader probe. Check the archive hash and both `loaderReturncode` and
`englishSetupReturncode` in `SMOKE_RECEIPT`. A missing result is not a pass.

For the first-run setup hint, inspect the optional `firstRunHint` field separately:

- `firstRunHint.config.state` is `not-checked` during package replay because the
  loader probe accepts older archives that may predate the hint.
- With `--english-setup`, `firstRunHint.english.state` is `checked` when the
  blank-profile probe verifies the hint, `not-checked` when the package is off
  the Windows system drive, or `not-applicable` for the original pre-hint 0.1.5
  entry (identified by its hash, not the version string alone).

Read `reason` for either non-checked state. Only `checked` confirms the hint;
neither a missing probe record nor a zero exit code alone establishes coverage.

The wizard runs in isolated profiles against simulated speech components. This
does not qualify real provisioning, recognition, playback, a live provider or
the public registry. Do not reuse the result after changing packaged bytes.

## Explicit STT smoke

`npm run smoke:stt -- --help` describes the source-checkout tool without loading
models or starting conversion. An actual smoke is **real local inference**, not
a routine regression check. It requires separately reviewed existing reference
models/runtime, your own audio file, an exact expected transcript and FFmpeg for
file conversion. It uses no private fixture or workstation-specific executable.
Paths below are placeholders; replace them with reviewed absolute paths:

```powershell
$env:PI_VOICE_STT_RUNTIME = 'D:/VoiceBridge/stt/runtime'
$env:PI_VOICE_STT_MODELS = 'D:/VoiceBridge/stt/models'
npm run smoke:stt -- --audio 'D:/reviewed-audio/sample.wav' --expect 'This is a test.' --language en --ffmpeg 'C:/reviewed-tools/ffmpeg.exe'
$smokeExit = $LASTEXITCODE
if ($smokeExit -ne 0) { throw "STT smoke failed: $smokeExit" }
```

`--language` defaults to `it`, matching the reference adapter; specify it explicitly
for another supported language. Exit codes are 0 for success/help, 1 for runtime
or transcript mismatch, and 2 for invalid usage. Missing required flags, invalid
argument syntax, or unavailable audio/converter files fail before conversion.
Model size/hash checks run after conversion and before native loading or inference;
invalid models therefore stop inference but may follow an FFmpeg conversion.
A transcript mismatch is a failure, not a successful diagnostic printout. Model
pins and runtime checks still apply; nothing is downloaded or repaired automatically.
This path does not open the microphone or play audio, and does not qualify
capture devices, another adapter or provider submission.

Superseded one-off setup helpers, when archived, are retained byte-for-byte under
`docs/evidence/archive/legacy-material-2026-11-25/` locally. They are historical
material, not alternative current setup instructions. Use `/voice-bridge config`
or the reviewed manual reference procedure instead.
