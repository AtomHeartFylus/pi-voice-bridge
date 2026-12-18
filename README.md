<p align="center">
  <img src="assets/banner.png" alt="pi-voice-bridge — luminous sound waves woven into a bridge" />
</p>

<h3 align="center">Speak to Pi. Hear it back.</h3>

<p align="center">
  <b>Voice input and spoken replies, on your terms.</b><br>
  Review what you say. Choose the engines, voices and languages you use.
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#speak-review-listen">Features</a> ·
  <a href="#feature-demos">Demos</a> ·
  <a href="#controls-and-settings">Controls</a> ·
  <a href="#documentation">Docs</a> ·
  <a href="#development">Development</a>
</p>

**Pi VoiceBridge** connects your voice to the Pi coding agent. Dictate a message, review the transcript and hear the reply without changing the conversation text. Speech-to-text (STT) and text-to-speech (TTS) backends are replaceable: use a compatible local engine or connect a user-selected service through an adapter.

## Quick start

You need **Pi**, **Node 24 or newer**, and **Windows x64** for capture and native controls. VoiceBridge runs in Pi's **interactive terminal**, not print, JSON or RPC mode. Speech backends have their own [prerequisites](docs/installation.md#scope-and-prerequisites); Python is needed only by backends that use it, such as the reference Kokoro setup. VoiceBridge 0.1.5 is tested without audio on **Pi 1.10.0** with Node 24.18.0 on Windows x64; releases up to 0.1.4 were tested on Pi 1.7.0. Other Pi versions may work but are untested.

### 1. Install

From a terminal in your project, install the package and start Pi:

```powershell
pi install npm:pi-voice-bridge
pi
```

Alternatively, use the pinned Git source **instead of** the npm package:

```powershell
pi install git:github.com/AtomHeartFylus/pi-voice-bridge@v0.1.5
pi
```

Use only one VoiceBridge source per session. Installation registers the extension; it does not install speech engines or models. See the [installation guide](docs/installation.md#install-from-npm) for details and other installation options.

### 2. Configure speech

Inside Pi, run:

```text
/voice-bridge config
```

Choose **Both** for voice input and spoken replies. Select existing backends, or review and explicitly approve a reference installation plan. Opening the wizard starts no recording, playback or automatic download.

For reference backends, the wizard offers English and Italian presets; English is listed first for a new backend, while **Keep current** comes first for an unchanged backend. These are explicit choices, not a change to existing settings or the reference adapters' Italian fallback.

Save the configuration, then check `/voice-settings`: keep **auto-send off** and the optional **reader off** for the review-first workflow below. Setup preserves existing preferences. Run `/reload` to activate saved mode and backend-path changes. If you updated extension code, start a **new Pi process** instead. See [guided configuration](docs/configuration.md) for backend choices and recovery.

### 3. Speak, review, send

1. Wait until Pi is idle, with an empty editor and no pending messages. Save any existing draft first.
2. Press **F6** to start capture and **F7** to finish. Wait for transcription and confirmed capture closure.
3. Review and edit the **unsent draft**. Press **Enter once** when ready to send it to Pi's normal conversation provider.
4. Hear the matching eligible reply. Press **Esc** to stop speech. Unrelated typed replies remain silent in ordinary mode.

## Speak, review, listen

- **Review before sending:** Dictation becomes an editable draft in Pi's normal editor. Auto-send is off by default.
- **See voice activity:** Native widgets animate listening, processing and speaking in the current theme, without replacing the editor or footer. They show operation states, not audio levels.
- **Hear matching replies:** Spoken replies keep the conversation text unchanged. [Long replies](docs/backends.md#long-ordinary-voice-replies) use bounded speech requests rather than silent truncation; stopping cancels the unread remainder.
- **Keep working:** Optional [busy steering](docs/voice-steering.md) lets you dictate while Pi is working. The separate [final-response reader](docs/voice-reader.md) can read eligible non-voice finals in current-branch order, without requiring another extension or persona. Both are off by default. Select the reader by restarting Pi with `--voice-reader on`; saved permission ON and `/reload` alone never select an unflagged process, and saved OFF wins.
- **Choose engines, voices and languages:** Whisper + Silero and Kokoro are reference backends, not requirements. Configure alternatives through the [backend contracts](docs/backends.md).

The reference STT runs locally; a custom backend may use an external service. Review adapter code and data destinations before enabling it. Transcripts you send to Pi follow its normal conversation provider.

## Feature demos

Captured from **Pi 1.8.0's actual Windows terminal UI**, with VoiceBridge's real widgets, standard editor and footer—not a redrawn interface. These silent, scripted walkthroughs use **simulated STT, TTS and model responses** in an isolated session. Timing is staged; they do not demonstrate microphone recognition, audible playback, backend quality or performance. The activity indicators show operation states, not measured audio levels.

### Dictate, review, edit

**F6** starts preparation, then listening appears after the recording acknowledgement. **F7** ends capture. Transcription becomes an **unsent draft**; the example edits it in Pi's normal editor without submitting it.

![Actual Pi UI: preparation, listening, transcription and editing an unsent voice draft; audio and model are simulated](assets/demos/voice-input.gif)

### Send, follow the reply, interrupt

Continuing that voice draft, **Enter** sends the edited text once. Pi displays the reply normally; VoiceBridge shows speech preparation, then the speaking pulse only after the backend's speaking acknowledgement. **Esc** requests a stop; the UI waits for closure rather than treating the request as proof that audio stopped. The displayed conversation text stays unchanged.

![Actual Pi UI: sending the reviewed voice draft, displaying the attributed reply and interrupting speech; audio and model are simulated](assets/demos/voice-reply.gif)

## Controls and settings

| Control | Purpose |
| --- | --- |
| F6 / F7 | Start / finish capture. |
| Esc | Cancel capture, stop a spoken reply, or pause the optional reader. |
| `/voice-bridge config` | Set up backends or review a reference installation plan. |
| `/voice-settings` | Change persistent preferences: auto-send, capture duration, backend paths and optional workflows. |
| `/voice-bridge doctor` | Inspect saved, desired and active configuration without recording or playback. |
| `/voice` | Start a confirmed 10-second recording test, not an audio-free diagnostic. |
| `/voice cancel` | Cancel the active voice operation. |
| `/voice pause` / `/voice resume` / `/voice status` | Control or inspect the optional reader when enabled. |

Optional [Windows remote control](docs/installation.md#optional-windows-remote-control) can target an explicitly selected Pi session from user-assigned application shortcuts; no keyboard brand, special keys or persona is required.

Preferences apply across projects using the same Pi agent directory. **Saved settings take precedence over CLI and environment bootstrap values.** See [voice settings](docs/voice-settings.md) for flags, activation and recovery, or [the everyday workflow](docs/voice-workflow.md) for capture, cancellation and optional remote control.

Preparing a TTS backend alone does not turn ordinary typed replies into spoken replies; see [TTS-only setup and reader scope](docs/configuration.md#tts-only-is-backend-preparation-not-a-generic-reader).

## Documentation

- [Guided configuration and recovery](docs/configuration.md)
- [Installation and prerequisites](docs/installation.md)
- [Backend configuration, trust and contracts](docs/backends.md)
- [Persistent settings](docs/voice-settings.md)
- [Busy steering](docs/voice-steering.md) and [final-response reader](docs/voice-reader.md)
- [Pronunciation lexicon](resources/pronunciation/README.md)
- [Contributing and development checks](CONTRIBUTING.md) · [Security](SECURITY.md) · [Changelog](CHANGELOG.md)

## Development

From a reviewed source checkout, run the hardware-free Node suite with the [documented development toolchain](CONTRIBUTING.md#checks):

```powershell
npm test
```

No dependency installation is needed for this suite. See [Contributing](CONTRIBUTING.md) for host API, Python and package checks, and the [full Windows non-audio gate](docs/installation.md#reproducible-windows-development-gate) for their prerequisites. [CI](https://github.com/AtomHeartFylus/pi-voice-bridge/actions/workflows/checks.yml) runs the host-free suite and package dry run on pushes, pull requests and manual runs. Pull requests, pushes to `main` and manual runs also exercise the full Windows gate, including Pi integration and offline package installation. These checks do not use physical audio.

The [tested environment matrix](docs/installation.md#scope-and-prerequisites) records specific verification baselines, **not an exhaustive Pi or Python version compatibility list**. Other versions may work; untested combinations are not covered by those results. Python requirements depend on the selected backend.

<details>
<summary>Development alternative: load a local checkout</summary>

From your target project, adapt the path to the reviewed source directory:

```powershell
pi -e "C:/path/to/pi-voice-bridge"
# Or register the directory persistently in this project only:
pi install "C:/path/to/pi-voice-bridge" --local --approve
```

`-e` loads for one invocation. `--approve` grants project trust; review the source and project configuration first. Keep a registered directory at a stable path, and use only one VoiceBridge source per session. Loading does not disable saved preferences or automatically set up backends, reload Pi or start audio. See [local registration and removal](docs/installation.md#load-a-local-checkout-for-development).

</details>

## License

MIT for original code, copyright 2026 Filippo Milanoli Turlotte. See [LICENSE](LICENSE) and [third-party notices](THIRD_PARTY_NOTICES.md).
