# Voice settings

Use `/voice-settings` for preferences, or `/voice-bridge config` for [guided backend setup](configuration.md), including existing paths and approved reference installations. Voice settings use Pi's supported select/input dialogs. Pi exposes no supported extension hook for adding rows to native `/settings`; this is a separate command, not a native settings entry. No core modification or extra dependency is needed.

## Find a setting

The opening menu groups choices by task rather than configuration key:

| Section | Choices |
| --- | --- |
| **Voice input** | Voice input permission, automatic sending and recording time limit. |
| **Spoken replies** | Replies to voice messages, and the separate opt-in reader for other assistant replies. |
| **Optional workflows** | Dictation while Pi is working, and Windows remote-control permission. |
| **Advanced backends** | Separate speech-to-text, text-to-speech and remote-control paths/options. For guided setup, close settings and use `/voice-bridge config` instead. |
| **About these settings** | Shared preference scope, file location, precedence, activation and any inert legacy values. |

Select a setting to see what it does, its **In use now** and **Saved preference** values, any **Unsaved change**, and when a change takes effect. Technical keys appear in the detail view only. Compact section rows flag unsaved edits and explicit saved values that differ from the active configuration; they are not indicators of running audio hardware. A capture preference marked **saved; not active** does not apply to the next capture automatically: explicitly re-select that saved choice and use **Review and save**, or reload preferences. Re-selecting it creates an application request even when its value on disk is unchanged; Review labels it **apply saved choice; next capture**. Cancel leaves it inactive.

- **Process selection.** For the reader and remote-control permissions, **In use now** states both the permission and whether this Pi process is selected, for example *permission ON; this Pi process is not selected (restart Pi with `--voice-reader on`)*. Saving or `/reload` never selects a process; only the raw `--voice-reader on` / `--voice-control on` launch flag does.
- **Inactive voice runtime.** If the runtime is not running in this process (for example after a startup configuration error), details say so instead of showing values as in use, and every change is described as needing `/reload` or a restart; saving applies nothing in that process.
- **ON / OFF** make an explicit saved choice. Turning on voice input permission does not start capture; turning on spoken reply permission alone does not read ordinary typed replies.
- **Edit value** opens a number, path or JSON input. Blank input keeps your existing value or draft; Esc returns without editing.
- **Use startup value** removes this field's saved override. It follows CLI/environment bootstrap values or defaults, so it is **not another spelling of OFF**. The detail and review views preview the resolved result (for example **Startup: ON**) using the current draft and launch inputs, without activating it. Path previews include runtime-derived defaults: removing a Python override, for example, uses the Python path derived from the reviewed Kokoro folder, including an unsaved folder edit. These derived values are presentation only; they are not saved as new overrides. If that configuration cannot be resolved, the preview explicitly shows **Startup: unavailable**; saving still validates the complete configuration.
  When the startup value of automatic sending resolves to ON, Review states that the next capture will be sent automatically, without review.
- **Back**, or Esc inside a section, goes up one level without losing the draft. **Cancel**, or Esc at the opening menu, closes without saving.
- **Review and save** lists only your changes and their activation timing. Select a change to inspect or correct its full values. **Save changes** is the only write action; Back or Esc retains the draft for further editing. An unchanged draft performs no write. Opening Review with no changes, or reverting its last change, returns to the opening menu rather than closing settings.

Opening or navigating settings never records, plays audio, downloads an engine or runs a backend test. Saving does not automatically reload Pi or stop an active operation.

## Stop now and save OFF

1. Close any VoiceBridge dialogs first. Use Esc or `/voice cancel` to request
   cancellation of current capture or ordinary playback. `/voice pause` instead
   voluntarily pauses the optional reader and retains its queue; it does not stop
   ordinary playback or capture.
2. Wait for actual confirmed closure before proceeding. A cancellation request,
   elapsed time or UI indication alone is not proof that a child closed; do not
   clear ownership when closure is unconfirmed.
3. Save the desired OFF modes in `/voice-settings`. Saved OFF does not stop an
   active operation and mode changes are pending until activation. With code
   unchanged, explicitly run `/reload`, then use `/voice-bridge doctor` to inspect
   active and pending configuration. Neither action proves physical closure.

## Preference scope and activation

**Preference data is not module code.** With the loaded implementation unchanged, native Pi reload re-reads the preference JSON and applies saved mode/path values. ACTIVE means the configured value consumed by the extension, not that a microphone/player/receiver is physically running or that ownership is eligible.

Manual JSON edits are not watched: they take effect on preference reload or new startup, including autosend/duration. Only capture fields explicitly reviewed and saved in the current dialog apply to future captures directly; this is not a filesystem watcher. An unrelated save still merges disjoint concurrent edits into the file, but does not activate their auto-send or recording-limit values. This applies to both concurrent ON and OFF choices: unreviewed capture changes remain pending until an explicit preference reload or new startup.

The qualified loader has a separate known limitation: updating `.ts` entry code through reload can retain cached direct/transitive `.mjs` module code. Start a **new Pi process** to adopt changed `.mjs` code reliably; `/reload` does not guarantee those modules are refreshed. Preference-only edits need no process restart with unchanged module code, **except that selecting an unflagged reader or remote-control process requires restarting Pi with `--voice-reader on` or `--voice-control on`, respectively**. Saving either permission ON and `/reload` cannot add that process selection. Neither reload nor restart is executed automatically.

The user-scope file is `<agent-dir>/voice-bridge.json`, where Pi's `getAgentDir()` resolves the agent directory (including `PI_CODING_AGENT_DIR`). It is shared across all projects using that directory. Only fields explicitly selected and saved in the UI are persisted; merely viewing the menu or changing another field does not copy inherited CLI options into it. No file is created on read or cancel. The extension does not modify Pi's own `settings.json`.

Schema: `{ "version": 1, "values": { ...partial values... } }`. Per-field precedence is persisted value > CLI bootstrap > default; persisted paths override their `PI_VOICE_*` environment fallback. CLI flags therefore cannot silently override a saved UI choice. **Use startup value** removes an override and may restore a CLI flag on this invocation, or the default when that flag is absent. Paths must be nonempty absolute paths. Neither persistence nor runtime application mutates `process.env`.

Malformed/oversized/unsupported settings produce a visible error and disable the voice runtime rather than silently activating optional features. Save does not overwrite a malformed file. Writes merge the selected patch into the latest file under an exclusive lock and replace the file atomically; failed writes do not report success. A crash may leave `<file>.lock`; a later save fails visibly instead of deleting another writer's lock or polling. For manual recovery, stop all participating writers, back up the data file, and remove only the exact confirmed stale lock. Age or PID alone does not prove abandonment. The extension does not repair these automatically.

Each setting's detail view deliberately shows active values, persisted overrides, and pending edits, including full backend options and argv. The opening menu and compact backend rows do not dump these values. These fields are **not credential storage**: do not place tokens or passwords in them. Use the trusted adapter's separate credential mechanism and review its data handling. Save validates the explicit patch; errors retain the draft in the current menu. If a concurrent writer changed a field being edited, close and reopen the menu, then explicitly reapply the desired values; do not rely on Cancel to preserve a draft after closing. Disjoint concurrent changes are retained. Cancel and unchanged drafts perform no write. Autosend and duration update the next capture only; an existing operation keeps its snapshot. The menu refuses changes during capture/ASR and prevents capture from starting inside the dialog.

If optional external voice control fails or loses its binding during local dictation, an otherwise eligible local result requires **draft review, even with auto-send enabled**. After normal settlement it remains an attributed voice draft: review/edit it and send manually. Session/branch changes, a nonempty editor and explicit cancellation still prevent stale insertion; remote-origin dictation is cancelled rather than recovered as local text.

STT/control/TTS/reader/busy-steering and path changes are saved but require an explicit user **preference reload with unchanged module code**. A saved OFF value is not active until applied by that reload. The save notice lists human-readable changed setting names, active voice-input/spoken-reply permissions and the exact list of settings awaiting preference reload, not the complete active object or option/argument values. When an ON reader or remote-control result is being saved or remains pending, the notice also states its required `--voice-reader on` / `--voice-control on` process selection; preference reload alone cannot select an unflagged process. OFF results, including removal of an override that resolves to OFF, do not request those launch flags. Runtime-unavailable or invalid-configuration states are described in plain language rather than internal keys. Errors distinguish format/schema, lock contention, conflicts and permission failures without echoing parser excerpts or arbitrary underlying messages. There is no automatic reload, queue replay, microphone opening or test playback. A loaded reader collects subsequent eligible finals, not historical conversation entries. Queued content follows the [reader's in-memory persistence limits](voice-reader.md#voluntary-stop-and-errors); reloading does not promise replay or audibility.

The optional version 1 backend fields `sttAdapter`, `sttOptions`, `ttsCommand`, `ttsArgs`, and `ttsOptions` configure adapters; see [backend configuration and bounds](backends.md). Persisted values override their corresponding environment bootstrap values; **Use startup value** restores the environment value when present, not necessarily the reference backend. A schema-valid TTS argument draft can remain saved with TTS disabled, but is excluded from the active runtime environment. Enabling TTS requires a selected command for those arguments.

The guided wizard uses explicit **Keep current / Edit / Clear / Inherit** choices for backend JSON inputs. Keep omits a field, preserving inheritance; Clear saves an empty object or custom argv array where valid; Inherit removes the saved override and may expose an environment value. Blank in the wizard's Edit dialog keeps its reviewed input. Blank in settings' **Edit value** also keeps the current value or draft; removing an override requires the separate **Use startup value** action. A backend switch requires a deliberate inputs decision. The wizard reviews a copied initial snapshot and checks relevant input values and provenance before effects and under the save lock; unrelated concurrent edits still merge. See [safe reconfiguration](configuration.md#reconfigure-without-resetting-existing-inputs).

Defaults: STT enabled (manual capture only), auto-send off, max seconds 60 (integer 1–300), remote-control permission off, TTS enabled (permission only), final reader off, busy steering off. `finalReaderEnabled` is a permission/veto, not a process selector: reading also requires raw `--voice-reader on` in this Pi process, active TTS and current-session/branch provenance. TTS permission alone permits attributed voice replies, not every arbitrary final. No persona or coordination extension is required. Optional absolute paths: `sttRuntime`, `sttModels`, `kokoroDir`, `python`, `controlHost`. STT permission does not open the microphone. Mode/control and path changes require reload; auto-send and max seconds affect the next capture only.

## Select a reader process

Launch or restart the intended interactive Pi process with `--voice-reader on`. Effective `finalReaderEnabled` permission must also be ON: absent a saved override, the flag supplies it; saved OFF wins; saved ON without the flag never reads. `/voice-settings` can change permission, but saving ON plus `/reload` cannot select an unflagged process. There is no `/voice reader on` command. Selection lasts for this Pi process, including `/new`, `/resume` and session switches; it does not transfer queued text into another session or branch. Reader and control flags select their capabilities independently. If the process was already flagged, unchanged-code permission changes still need explicit preference reload; turning permission OFF is not a stop-now action.

## Select a remote-control recipient

`remoteControlEnabled` is a saved permission, not a global recipient selector. Start the intended interactive Pi process with `--voice-control on`; both that explicit per-process selection and the effective permission must be ON. With no saved override, the flag supplies the bootstrap permission. A saved OFF still wins. A saved ON without the flag starts no receiver in other Pi processes. The exclusive local endpoint admits only one receiver and never automatically takes over another session. See [remote setup](installation.md#optional-windows-remote-control).

## Upgrading legacy optional modes

Version-1 `readerEnabled` and `orchestratorEnabled` values remain readable, type-validated and preserved during unrelated saves, but are **inert**. They are not translated into `finalReaderEnabled` or `remoteControlEnabled`; an old ON is not consent for broader generic reading or control. The deprecated `--voice-orchestrator-reader` and `--voice-orchestrator` flags likewise grant no permission. Deliberately choose the replacement modes: launch/restart with `--voice-reader on` for the reader, review its permission in `/voice-settings`, and use the explicit remote-process selection above for control. Unrelated backend, capture and path preferences remain intact. Reads do not rewrite the file or silently migrate settings. Saving the new keys is forward-only for older releases: a release that does not recognize them rejects that shared settings file. Keep a backup before saving replacement modes, or use an isolated agent directory when testing an older release. Do not mix old and new VoiceBridge runtimes against the same settings while changing modes.
