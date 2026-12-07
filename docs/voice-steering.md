# Dictation while working

This path is **off by default**. Enable it with a bootstrap setting:

```powershell
pi --voice-busy-steering on
```

Saved preferences take precedence over CLI bootstrap settings; see [voice settings](voice-settings.md). F6/F7 need no remote-control setup or other extension. An optional [Windows remote](installation.md#optional-windows-remote-control) additionally requires `--voice-control on` in the intended Pi process and effective remote-control permission. Do not run competing receivers. No restart or reload is automatic.

## Behavior

- When Pi is idle, F6 or the remote toggle starts a voice capture; the transcript appears as an editable draft unless auto-send is enabled.
- When Pi is working and the option is `on`, F6 or the remote toggle prepares capture and shows the active steering dictation indicator. Opening the microphone still requires that explicit user action. The remote `recording` response arrives only after the recorder confirms startup; warmup, receipt of the command and a beep do not confirm recording.
- F7 or a second remote toggle ends recording. Nothing is sent until the audio process confirms a valid close.
- With `--voice-auto-send off` (default), an editable draft appears. For a still-recognized steering draft, **Enter** is consumed by the extension and requests one delivery via Pi's steering API, not a second editor submission. Observed keyboard edits preserve provenance; programmatic replacement or ambiguous context invalidates it. Unrecognized text remains normal editor text and is not sent by the extension.
- With `--voice-auto-send on`, a valid transcript requests one automatic delivery. This is a separate opt-in from busy capture.
- At delivery Pi queues **steering if still working**, or starts a normal new message if finished. Steering enters at Pi's tool/turn boundary; it does not instantly interrupt a running tool.

## Cancellation and context

Esc, remote cancel or `/voice cancel` before delivery invalidate capture or draft, preventing automatic submission. Esc leaves a draft as ordinary text without voice provenance. After delivery is requested, withdrawal from Pi's queue is not guaranteed. The extension API is fire-and-forget: the notification means **send requested**, not confirmed delivery or processing. There is no automatic retry.

Session, ordered branch, the remote binding when applicable, and editor text are checked. Normal assistant/tool progression and extension-only state entries on the same branch do not cancel capture; concurrent new input, other queued messages, session/branch changes, navigation or loss of remote-control ownership invalidate it. This path does not bypass compaction or other Pi engine guards: rejection remains rejection, without implicit retry.

The player must finish and confirm close before the microphone opens. A kill/stop request alone does not release the audio channel. Idle capture constraints are separate from busy steering. Model-visible custom messages are not harmless extension-state entries and do not receive a special preservation exception.

## Response reading and verification

With the reader off, voice-triggered reading does not attribute or automatically read a steering response based on equal text or the `extension` source; it supports attributed idle voice replies. The separate opt-in [final-response reader](voice-reader.md) reads eligible assistant finals, including steering, anchored to actual assistant message IDs in the branch; it does not infer attribution from voice origin or equal text alone.

Regression tests use fake recorders and players. The separate API qualification `node tests/voice-steering-pi-api.mjs` exercises real installed Pi APIs with simulated backend and input, without a model or audio; set `PI_VOICE_PI_ROOT` to the Pi installation directory. It does not test a microphone, playback, physical remote shortcut or interruption of real tools. Physical testing requires separate consent. Simulated tests do not establish physical hardware operation or adoption in a live Pi process.
