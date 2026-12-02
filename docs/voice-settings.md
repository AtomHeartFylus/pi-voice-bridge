# Voice settings

Use `/voice-bridge config` for [guided backend setup](configuration.md), including existing paths and approved reference installations. The extension registers `/voice-settings` as an advanced interactive menu using Pi's supported select/input dialogs. Pi exposes no supported extension hook for adding rows to native `/settings`; this is a separate command, not a native settings entry. No core modification or extra dependency is needed.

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

Manual JSON edits are not watched: they take effect on preference reload or new startup, including autosend/duration. Saving those two fields through the UI applies them to future captures directly; this is not a filesystem watcher.

The qualified loader has a separate known limitation: updating `.ts` entry code through reload can retain cached direct/transitive `.mjs` module code. Start a **new Pi process** to adopt changed `.mjs` code reliably; `/reload` does not guarantee those modules are refreshed. Preference-only edits need no process restart with unchanged module code. Neither operation is executed automatically.

The user-scope file is `<agent-dir>/voice-bridge.json`, where Pi's `getAgentDir()` resolves the agent directory (including `PI_CODING_AGENT_DIR`). It is shared across all projects using that directory. Only fields explicitly selected and saved in the UI are persisted; merely viewing the menu or changing another field does not copy inherited CLI options into it. No file is created on read or cancel. The extension does not modify Pi's own `settings.json`.

Schema: `{ "version": 1, "values": { ...partial values... } }`. Per-field precedence is persisted value > CLI bootstrap > default; persisted paths override their `PI_VOICE_*` environment fallback. CLI flags therefore cannot silently override a saved UI choice. `INHERIT` removes an override and may restore a CLI flag on this invocation, or the default when that flag is absent. Paths must be nonempty absolute paths. Neither persistence nor runtime application mutates `process.env`.

Malformed/oversized/unsupported settings produce a visible error and disable the voice runtime rather than silently activating optional features. Save does not overwrite a malformed file. Writes merge the selected patch into the latest file under an exclusive lock and replace the file atomically; failed writes do not report success. A crash may leave `<file>.lock`; a later save fails visibly instead of deleting another writer's lock or polling. For manual recovery, stop all participating writers, back up the data file, and remove only the exact confirmed stale lock. Age or PID alone does not prove abandonment. The extension does not repair these automatically.

The menu deliberately shows active values, persisted overrides, and pending edits, including backend options and argv. These fields are **not credential storage**: do not place tokens or passwords in them. Use the trusted adapter's separate credential mechanism and review its data handling. Save validates the explicit patch; errors retain the draft in the current menu. If a concurrent writer changed a field being edited, close and reopen the menu, then explicitly reapply the desired values; do not rely on Cancel to preserve a draft after closing. Disjoint concurrent changes are retained. Cancel and unchanged drafts perform no write. Autosend and duration update the next capture only; an existing operation keeps its snapshot. The menu refuses changes during capture/ASR and prevents capture from starting inside the dialog.

If optional external voice control fails or loses its binding during local dictation or an Exocom wait, an otherwise eligible local result requires **draft review, even with auto-send enabled**. After normal settlement it remains an attributed voice draft: review/edit it and send manually. The separate Exocom-wait timeout leaves a text-only draft. Session/branch changes, a nonempty editor and explicit cancellation still prevent stale insertion; remote-origin dictation is cancelled rather than recovered as local text.

STT/control/TTS/reader/busy-steering and path changes are saved but require an explicit user **preference reload with unchanged module code**. A saved OFF value is not active until applied by that reload. The save notice lists changed field names, active STT/TTS modes and pending reload keys, not the complete active object or option/argument values. Errors distinguish format/schema, lock contention, conflicts and permission failures without echoing parser excerpts or arbitrary underlying messages. There is no automatic reload, queue replay, microphone opening or test playback. A loaded reader collects subsequent eligible finals, not historical conversation entries. Queued content follows the [reader's in-memory persistence limits](voice-reader.md#voluntary-stop-and-errors); reloading does not promise replay or audibility.

The optional version 1 backend fields `sttAdapter`, `sttOptions`, `ttsCommand`, `ttsArgs`, and `ttsOptions` configure adapters; see [backend configuration and bounds](backends.md). Persisted values override their corresponding environment bootstrap values; `INHERIT` restores the environment value when present, not necessarily the reference backend. A schema-valid TTS argument draft can remain saved with TTS disabled, but is excluded from the active runtime environment. Enabling TTS requires a selected command for those arguments.

The guided wizard uses explicit **Keep current / Edit / Clear / Inherit** choices for backend JSON inputs. Keep omits a field, preserving inheritance; Clear saves an empty object or custom argv array where valid; Inherit removes the saved override and may expose an environment value. Blank in the wizard's Edit dialog keeps its reviewed input, unlike the advanced menu's explicitly labelled empty-to-INHERIT input. A backend switch requires a deliberate inputs decision. The wizard reviews a copied initial snapshot and checks relevant input values and provenance before effects and under the save lock; unrelated concurrent edits still merge. See [safe reconfiguration](configuration.md#reconfigure-without-resetting-existing-inputs).

Defaults: STT enabled (manual capture only), auto-send off, max seconds 60 (integer 1–300), orchestrator off, TTS enabled (permission only), reader off, busy steering off. Reader automatically speaks finals only with TTS and orchestrator ownership. Optional absolute paths: `sttRuntime`, `sttModels`, `kokoroDir`, `python`, `controlHost`. STT enablement does not open the microphone; TTS enablement does not enable the all-final reader: with that reader disabled, TTS permits attributed voice-reply/Exocom reading, not every arbitrary final. Mode/control and path changes require reload; auto-send and max seconds affect the next capture only.
