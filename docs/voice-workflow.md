# Voice workflow

Use the interactive Pi TUI. See [installation](installation.md) and [guided setup](configuration.md)
for prerequisites and backend configuration, and [voice settings](voice-settings.md) for active
preferences. Capture and controls currently target Windows x64. Loading the extension or opening
settings does not start recording.

## Capture, review, send

1. With Pi idle, no messages queued, and an empty editor, press **F6**. This is an explicit
   request to record. Backend preparation and “Opening microphone…” are not confirmation that
   recording has started. Wait for **Listening** above the editor: it follows the recorder's
   recording acknowledgement. The short start beep is a readiness hint after that
   acknowledgement, not a prerequisite or independent confirmation. If inaudible, use the widget.
2. Speak, then press **F7**, or let the configured capture limit end the recording normally.
   Both paths transcribe; a stop request is not completion. Only a valid result after successful
   process closure and context checks can become a draft or be submitted. Silence, cancellation,
   and invalid results do not send anything.
3. Review and edit the draft, then press **Enter** when ready to send. With TTS enabled, the
   **Voice draft ready** badge marks a draft eligible for reply reading. Observed keyboard edits
   can preserve attribution; clearing the editor, an unrecognized replacement, or a context change
   can invalidate it. **Esc on the draft** removes voice attribution without erasing the text.
   Even with the badge, Pi must observe a matching submission and turn before reading the reply.

`/voice` is a separate confirmed capture of about ten seconds and always leaves a draft on
success, even with auto-send enabled. The confirmation timeout is not recording time.
[Busy steering](voice-steering.md) is a separate opt-in with different submission behavior.

Auto-send is off by default. If you opt in, a valid manual capture can request one submission
without review, starting the model and potentially tools under the session's existing permissions.
**Submission requested** does not confirm acceptance, delivery, or execution. If the outcome is
unclear, inspect the session before sending again. VoiceBridge does not retry automatically or
create a replacement draft after an uncertain send.

## Activity feedback in Pi

VoiceBridge uses Pi's standard widget area above the editor, without replacing the
editor or footer, changing themes, or starting audio just to display activity.
The current theme supplies the indicator colors.

- **Listening:** a moving wave starts only after the manual recorder acknowledges
  recording. Preparation and opening the microphone have a separate progress indicator.
- **Transcribing / Preparing speech:** a progress animation distinguishes processing
  from capture and playback. The confirmed `/voice` test retains its combined
  recording/transcribing status because that path does not report separate phases.
- **Reading response:** a pulse follows the speech adapter's `speaking` status,
  including in the optional reader. Completed segments return to preparation while
  the next segment is pending.

These are **state animations, not live audio-level measurements**. They do not prove
that sound is audible or that a device has been released. Stop/cancel requests replace
the animation with closure-wait feedback; operation completion removes it or restores
the draft badge. Session shutdown disposes animation timers. Long status labels are
clipped only for terminal width; conversation and speech text are unchanged.

## Cancel or switch from playback to capture

- During capture or transcription, **Esc** or ordinary editor input cancels and discards the
  operation; ordinary input still goes to Pi. **F7 during preparation or opening** cancels rather
  than scheduling a late capture. **F6 during capture** does not start a second operation.
- `/voice cancel` cancels voice work, requests an ordinary playback stop, and clears draft
  attribution without deleting editor text. Voice cancellation does not undo a submission
  already requested or stop model/tool work already underway.
- During ordinary reply playback, **Esc** requests stop. In an otherwise eligible idle session,
  **F6** normally requests a handoff: stop playback, wait for player closure, recheck the session
  and editor, then start capture. **Esc**, **F7**, or ordinary input during the wait revokes the
  start. If closure is not confirmed, capture stays blocked. Enabling the reader does not
  bypass the ordinary player's closure barrier, even without verified reader ownership.
  See the [reader guide](voice-reader.md) for queue, pause, and resumption behavior.

## What can be heard with the reader off

With TTS enabled, ordinary reading speaks an eligible attributed final reply after Pi settles,
not streaming output, thinking, tool output, or arbitrary replies to typed input.

In a verified Orchestrator session with active remote-control ownership:

- A recognized Exocom arrival can trigger reading of the assistant's eligible final reply,
  never the raw peer message. A recognized turn can also leave a confirmed manual capture and
  its transcription intact when the session and branch checks still pass; an arrival during
  preparation or opening can cancel instead. If Pi is still busy when transcription finishes,
  the text can wait in memory for up to 30 seconds. If that wait expires with context still valid,
  it becomes a draft without auto-send. If remote-control ownership or the receiver fails,
  a local capture or waiting local transcript requires draft review instead of auto-send,
  provided its context is still valid. A retained remote transcript is discarded on receiver
  failure. Cancel or ordinary input can discard the waiting transcript.
- A recognized native pi-persona completion can let ordinary playback already in progress
  continue if context still permits. That exception does not preserve capture or make the worker
  report or the resulting wake reply eligible for reading by itself.

These exceptions use structured local metadata for attribution, not message prose or sender
authentication. The opt-in [Orchestrator finals reader](voice-reader.md) has separate rules.

## Optional Windows remote control

Follow [native control setup](installation.md#optional-orchestrator-remote-control). In iCUE or
similar software, use **Launch Application** for the toggle and cancel launchers, once per press
with **no hold repeat**. Do not use a keystroke macro. The launchers address the verified Orchestrator
receiver, not the focused window or a fixed conversation. The receiver must be explicitly enabled;
Pi verifies the ready Orchestrator owner for that session. One receiver owns the endpoint; a second
cannot take over. To change recipients, stop the old receiver before starting the intended one.

Toggle requests capture, finishes confirmed recording, or cancels a start still preparing. During
finish or transcription it may report busy; use cancel to discard. Launcher startup is not proof
of recording: the `recording` reply follows the recorder acknowledgement. The request deadline is
separate from the configured capture duration; the launcher can exit after acknowledgement without
stopping capture. `finishing` and `cancel-requested` acknowledge requests, not physical release.
A timeout means **outcome unknown**. Inspect the recipient's status before acting; do not blindly
retry a toggle. Control uses a local same-user Windows named pipe, not a network control channel
or a security sandbox against other code running as that user.

## Known limitations and physical checks

Closing `/voice-settings` wakes eligible queued reading, including after cancellation or an
error. This does not bypass reader holds, ownership checks, or an unresolved capture slot;
use `/voice status` and, when eligible, `/voice resume` to inspect and retry.

Software status does not establish audibility, instantaneous device release, or absence of speaker
bleed into the microphone. Check cue timing, first-word capture, and bleed by listening and testing
on the intended hardware; headphones can reduce bleed. Physical remote-key behavior and focus
also need separate verification. Setup and non-audio checks do not qualify those behaviors.
