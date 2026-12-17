# Guided configuration

Run `/voice-bridge config` in Pi's interactive TUI after installing VoiceBridge.
The wizard configures speech input (STT), spoken replies (TTS), or both. It does
not open the microphone or play a test, and it does not enable auto-send, remote
control, busy steering or the all-final reader. Existing automation preferences
are preserved; review them in `/voice-settings`. For the ordinary review-first
journey, follow the [quick start](../README.md#quick-start), including explicit
preference activation before capture.

The interactive extension can suggest `/voice-bridge config` once per loaded
instance if a default model or Python executable is missing. This lightweight
check is limited to enabled reference backends and package defaults on the
Windows system drive. It skips configured locations and does not follow links
inside the package. It does not save a preference, run diagnostics or start setup.
Use `/voice-bridge doctor` after a capture failure to check the active
configuration, including any custom paths.

## Choose the next recovery action

Finish or cancel current voice activity before opening configuration or diagnostics;
a long ordinary reply still owns audio between its child batches.

| Symptom | Next action |
| --- | --- |
| Saved choices are pending, or the active runtime is unavailable | Run `/voice-bridge doctor` while idle to compare saved, desired and active snapshots. Repair with `/voice-bridge config` or `/voice-settings`, explicitly `/reload` preferences with unchanged code, then inspect active state again. A code update instead needs a new Pi process. |
| Paths/assets or reference model hashes fail static checks | Select the correct existing components, or deliberately review a new reference installation plan. Do not disable integrity checks or infer engine compatibility from file presence. |
| Static checks pass but a custom backend fails | Check the selected adapter against the [backend contract](backends.md). Static diagnosis does not execute it, test inference or prove working audio. Do not silently switch engines or retry uncertain effects. |
| Saved settings are malformed, or a write is blocked | Back up the preferences file and follow [settings recovery](voice-settings.md) for schema or confirmed stale-lock repair. The UI does not overwrite invalid data or remove another writer's lock. |
| Capture, playback or setup stop is unconfirmed | Keep competing work blocked. Confirm the owned process/tree has actually stopped with OS tools; UI state, a kill request and elapsed time are not proof. See [cancellation and recovery](#cancellation-and-recovery). |
| Setup left a partial directory or completed files without saved settings | Retain it for inspection. After confirmed closure, use a fresh destination for another install, or manually complete/review the existing files before selecting **Existing reference**. No automatic deletion, retry or activation occurs. |

[Detailed diagnostics](#inspect-configuration-without-applying-it) separate static
checks from inference/audio. [Saving OFF](voice-settings.md) is not a stop-now
command; configuration and cancellation do not authorize a provider submission.

## TTS-only is backend preparation, not a generic reader

Preparing a TTS backend alone does **not** make ordinary Pi typed replies spoken.
Ordinary voice-reply playback requires voice attribution; the separately enabled
all-final reader requires launching/restarting Pi with `--voice-reader on` in that
process, effective `finalReaderEnabled` permission and active TTS. Saved ON and
`/reload` alone cannot select an unflagged process; saved OFF still wins. Selection
lasts through conversation switches in the same process, with no in-session activation
toggle. It does not require another extension or persona. See [reader scope](voice-reader.md). Backend setup adds no new speech
trigger and does not enable reader, remote control or auto-send.
Existing automation preferences are preserved.

Selecting TTS-only shows this limitation before collecting paths or planning an
installation. Choose **Continue backend-only preparation**, **Choose another
mode**, or **Cancel**. Preparing a backend is allowed even when its intended
future owner is not active. The disclosure separates the opening active-state
snapshot from saved/desired reader changes awaiting preference reload; it does
not claim that pending preferences are already active. STT-only and Both retain
the normal capture and attributed-reply workflow.

## Inspect configuration without applying it

Run `/voice-bridge doctor` while Pi is idle, with capture/playback and setup
finished. It shows three separate captured states: **saved preferences** (USER
scope), **resolved desired configuration** (saved > CLI bootstrap > environment >
defaults), and the session's **active runtime snapshot**. Desired preferences are
not silently activated. Desired preferences retain valid dormant TTS drafts;
the active runtime view and checks exclude them while TTS is off. Pending keys
compare desired preferences with the preferences loaded by this session (including
dormant drafts), not with the stripped active runtime projection. An unchanged
dormant draft is therefore not eternally pending; a changed draft can await
preference reload without activating TTS. Pending keys require explicit preference
reload; if activation failed, the active runtime is marked unavailable rather than replaced
with desired values. Invalid saved data remains untouched and is labelled invalid.

Static checks use only that captured active runtime and its enabled directions.
Disabled directions require no assets. A missing file or model hash mismatch is
not a hardware test: inference, custom protocol, Python/native imports,
microphone and playback remain untested. Options and argument values are redacted
from diagnostic pages; this is not a credential store. Use Next/Back/Close to
review bounded pages; Esc or a session/context change cancels the inspection.
The command saves nothing, starts no process/audio and does not apply settings. Saved reader/control permissions and this process's explicit selections are shown separately. Select reading by restarting with `--voice-reader on`; saving ON and `/reload` cannot select an unflagged process. Likewise, saved remote-control ON without `--voice-control on` does not require or start a receiver. Reader and control selection are independent.
The standalone `scripts/doctor.js` inspects its own environment-bootstrap values,
not the preferences or runtime of an existing Pi process.

## Choose existing components or install a reference configuration

For each enabled direction, choose one of these paths:

- **Existing reference installation:** provide absolute paths to the STT runtime
  and model directory, or the Kokoro directory and its Python executable.
- **Custom compatible backend:** provide a trusted STT adapter module plus the
  recorder runtime, or a trusted TTS executable with its argument array. Options
  are JSON objects. Review the [backend contracts](backends.md): file presence
  does not prove that an arbitrary engine implements them. A custom backend may
  send audio or text to a service. Options/argv appear in deliberate configuration
  review and persisted preferences; they are **not credential storage**. Do not
  put secrets in them. JSON syntax/schema notifications identify the field but do
  not echo the submitted text or parser excerpts.
- **Install the reference:** choose a new directory for each backend. STT
  uses the pinned Whisper/Silero models and Windows runtime packages. TTS
  uses Kokoro and a dedicated Python virtual environment. These are supported
  starting points, not requirements for other backends or languages.

### Where new reference installations go

The wizard suggests locations next to the user-scoped settings file, outside
the npm package. That keeps engines and models in place when the package is
replaced. The base is the **current Pi agent directory**, not the project:

| Choice | Suggested new directory | Contents |
| --- | --- | --- |
| STT | `<agent-dir>/voice-bridge/stt-runtime` | Recorder runtime and a `models` subdirectory |
| TTS | `<agent-dir>/voice-bridge/kokoro` | Kokoro models and the `venv-py313` environment |

Leave the directory input blank to use the suggestion, or enter another
absolute path with an existing parent. Review the resolved paths before
approving. Only approved setup can create the shared `voice-bridge` directory
or prepare a new installation. An existing installation is never overwritten:
choose **Existing reference** to reuse it, or enter a fresh destination.

**Upgrading?** No files are moved and no saved path is replaced automatically.
If your current paths are inside a package or development checkout, prepare
and select stable locations before removing that copy. Save, activate the
preferences and check `/voice-bridge doctor` before retiring the old files.
These suggestions do not change standalone runtime fallbacks or configure
the optional Windows control host.

### Language and voice presets

For existing or newly installed reference Kokoro backends, the **TTS JSON options
(Kokoro language/voice presets)** menu offers ready-to-use choices without JSON editing:

| Preset | Language | Voice |
| --- | --- | --- |
| **English (US) — Heart** | `en-us` | `af_heart` |
| **Italian — Nicola** | `it` | `im_nicola` |

English is the first choice for a new backend; **Keep current** remains first
when reusing an unchanged backend. Selecting a preset explicitly replaces the
TTS options with that language/voice pair, which appears in the final plan before
approval. It does not change existing settings automatically, detect the text's
language, change STT transcription options or download different models/voices.
Both voices are in the same pinned reference collection.

Likewise, for existing or newly installed reference STT (Whisper/Silero), the
**STT JSON options (Whisper language presets)** menu offers:

| Preset | `sttOptions` |
| --- | --- |
| **English** | `{"language":"en"}` |
| **Italian** | `{"language":"it"}` |

English is first for a new backend; **Keep current** remains first when reusing
an unchanged backend. Selecting a preset explicitly replaces only the STT
options, which appear in the final plan before approval. It does not change TTS
options, detect language, synchronize STT with TTS, download models or edit
existing settings automatically. The two preset menus are independent: in Both
mode you can choose Whisper **English** (`en`, the STT code) and Kokoro
**English (US) — Heart** (`en-us`, the Kokoro code).

**Edit**, **Clear** and **Inherit** remain available for advanced options. Custom
backends keep their own JSON options without reference-specific presets; custom
STT adapters get no Whisper presets. With no explicit TTS options, the adapter's
fallback remains Italian and `im_nicola`; with no STT options (or after
**Clear**), the reference STT adapter still defaults to Italian. See [backends](backends.md) for supported
languages and voices.
Capture and the reference setup target **Windows x64**; non-audio, provisioning
and physical qualification remain separate. The wizard does not download Node,
Python, the Visual C++ runtime or OS installers.
Prepare those prerequisites separately as described in [installation](installation.md).

For STT installation, identify the absolute `npm-cli.js` belonging to a trusted
Node/npm installation. It is invoked through Node without a shell. For TTS,
identify a trusted Python 3.13 x64 executable; setup creates its own venv rather
than installing packages into that interpreter's environment.

## Reconfigure without resetting existing inputs

Existing backend paths are offered as current values. Leaving an unchanged path
blank keeps it without copying an inherited path into saved preferences. An
**Install reference** destination must be new: the suggested path is not a
request to reuse the current installation.

Options and custom TTS arguments have separate intent choices:

- **Keep current:** leave the field out of the saved patch, preserving its value
  and whether it is saved or inherited. Available for the same backend.
- **Edit:** review the prefilled JSON in Pi's multi-line editor and provide an
  explicit replacement. Blank keeps that reviewed input; it does not silently
  clear it. If the current value is unavailable, enter replacement JSON or cancel.
- **Clear:** explicitly save `{}` for options or `[]` for custom-command arguments
  where valid. This is not inheritance or disabling a direction.
- **Inherit:** remove the saved override. An environment value may become effective.

A changed backend requires an explicit options/argument decision rather than
silently carrying or resetting the previous adapter's inputs. Reference TTS uses
built-in arguments: removing configured custom argv requires an explicit Inherit
choice, and inherited environment argv can still prevent reference setup.
Options and argv remain visible in deliberate review, not incidental notices;
they are not credential storage.

If the effective preview is unavailable, readable saved preferences remain
repairable. Valid individual inputs are still offered even when another field
needs correction. An unknown current JSON value requires an explicit replacement,
not a fabricated empty prefill. Review the resolved combination before approval:
current and resulting provenance are separate, and removing an override with no
inherited value is shown as unset/default rather than the removed value. Invalid
stored JSON or schema is not silently replaced or reset.

## Review before anything changes

The wizard first collects choices without installing or saving them. Its final
review presents the complete plan in bounded, navigable pages, followed by a
separate approval prompt. The review includes:

- the installation destinations and settings changes;
- model download URLs, exact sizes and expected SHA-256 values;
- pinned direct package versions, installer commands and upstream sources;
- the dedicated settings file and its **user scope across all projects**;
- licensing notices and the distinction between static validation and audio use.

Declining or cancelling before confirmation performs no installation or settings
write. After approval, setup rechecks the reviewed backend inputs and their
saved/inherited provenance before the first side effect, then executes only the
selected reference plans. It checks them again under the settings save lock.
Relevant drift requires a fresh review even when the new combination is valid;
unrelated concurrent preferences are retained. If drift is discovered after an
installation completes, its files remain available for inspection and recovery,
but stale preferences are not saved. There
are no npm install hooks, silent fallback engines, global PATH edits or automatic
privilege elevation. Runtime packages and models are not bundled with the bridge.

Model downloads must match both their pinned size and expected SHA-256. STT
package installation disables lifecycle scripts. Python dependencies are installed
as wheels into the dedicated venv. Direct versions are pinned; transitive packages
are resolved by the package managers and are not a certified cross-machine lock.
Dependencies and expanded files require additional space beyond the model sizes.
Review the [third-party notices](../THIRD_PARTY_NOTICES.md) before accepting;
VoiceBridge's MIT license does not relicense engines, weights or voice data.

## Validation, saving and activation

Setup checks selected paths and reference model hashes without importing custom
STT modules, loading native speech engines, running inference or accessing audio.
Unselected directions are disabled in the saved configuration and their models
are not required. Successful validation is **not** proof of custom protocol
compatibility, Python dependency importability, voice quality or physical audio.

Settings are saved only after the selected setup and static checks succeed.
`/voice-settings` remains available for advanced editing. Saved values take
precedence over CLI bootstrap flags and corresponding environment values. If an
inherited custom-backend environment override prevents selecting the reference,
remove that override explicitly before rerunning the wizard; setup does not edit
the parent process environment.

Mode and path changes require an explicit preference reload with unchanged module
code. Changed `.mjs` code requires a new Pi process for reliable adoption. The
wizard does not reload or restart Pi. See [settings scope and activation](voice-settings.md).
When ready to test capture, press F6 or execute `/voice` deliberately; those actions
authorize microphone use. Physical playback testing is separate as well.

## Cancellation and recovery

Press Esc to request cancellation. In a JSON Edit dialog, one Esc closes the
editor and cancels the wizard without saving. Session replacement, shutdown or
the start of other work also cancels setup. A cancellation request is not proof that an
installer has stopped: setup retains ownership until its operations settle and
blocks competing setup or capture in that Pi process. No settings are saved after
cancellation or a failed setup/check. Installer deadlines request termination;
Windows tree-stop confirmation and direct-child close are separate requirements.
If the Windows tree-stop request fails or times out, a fallback parent kill is
only best effort: setup remains blocked **even after the direct child closes**.
It does not automatically clear the slot, retry, save settings or report a
successful cancellation.

If termination is unconfirmed, use OS tools to stop the affected installer tree
and independently confirm it has stopped. Preserve the partial root and then
explicitly restart the affected Pi process before retrying in a **fresh**
directory. `/reload`, elapsed time and a parent PID disappearing are not recovery
proof. No automatic restart or stale ownership override is provided. Process-tree
qualification covers the reviewed Windows fixtures, not an OS sandbox or a
universal guarantee for arbitrary installer descendants.

Installation requires a new destination and refuses to overwrite an existing
root. A failure can leave a partially prepared directory; it is retained for
inspection rather than automatically deleted or retried. Choose a fresh directory
for another installation attempt, or use the existing-installation path after
manually completing and reviewing it. A settings-write failure can also leave
successfully downloaded components on disk without activating them.

### Non-audio Windows lifecycle qualification

Developers can run `node tests/windows-setup-process-smoke.mjs` on Windows x64
with the existing Windows PowerShell 5.1 prerequisite. This starts only reviewed,
harmless Node fixtures and a process-handle observer, not installers or speech
engines. The observer must report its opened handle before the **first actual
product stop request**, including a deadline that starts at spawn; a later
readiness event cannot repair that ordering. It observes direct-parent close and
descendant termination separately for cancellation and timeout before testing a
distinct fresh-root retry. Failed
roots and their byte/entry snapshots are retained for inspection; no failure
root is reused or overwritten. A fixture-cleanup fallback is a failed test, not
product-stop proof. Unsupported platforms fail rather than silently skip.

Set `PI_VOICE_PROCESS_SMOKE_OUTPUT` to an absolute evidence parent if desired;
the default is `.local-test/windows-setup-process`, with a new `run-*` receipt
for every invocation. Retain the enclosing command's native exit code as well
as its `results.json`. Receipts contain local paths and process metadata; review
before sharing. This qualifies only the known fixture lifecycle. It does not
prove clean real provisioning, physical audio/device recovery, native TUI or
arbitrary installer containment; those need separate consent and acceptance.
