# Contributing

Thanks for helping improve VoiceBridge. The canonical origin is
https://github.com/AtomHeartFylus/pi-voice-bridge. Work from a reviewed source
checkout; repository visibility and npm publication are separate maintainer decisions. Keep reports and patches focused, and describe expected and observed
behavior with a sanitized reproduction. Never post credentials, raw audio or
transcripts; report security concerns privately as described in [SECURITY.md](SECURITY.md).

## Checks

For the currently verified host-free Node suite, use **Windows x64 with
Node 24.18.0** and run `npm test`. No `npm install` is needed: runtime SDK peers
are supplied by Pi, not bundled for these fixtures. This suite includes CLI
validation tests tied to the gate's exact platform and Node version; it is not
a cross-platform Node 24+ compatibility claim.
`npm run test:host` selects the separate real-host cases and requires an absolute
`PI_VOICE_PI_ROOT` pointing to a trusted compatible installed Pi package, plus a
trusted npm CLI (`NPM_CLI_JS` when it is not alongside Node). Missing prerequisites
fail explicitly; do not infer a host from a global npm installation. The selector
partitions the complete test set without silently skipping host cases.

The complete Windows non-audio gate, exact reviewed tools and environment are in
[installation and verification](docs/installation.md#reproducible-windows-development-gate).
Missing prerequisites are not a reason to install dependencies automatically.
Windows x64 is the qualified platform; host-free tests alone do not establish
support for another platform or Pi version.

The GitHub workflow runs the host-free Node suite and package dry run on every
push, pull request and manual run. On pull requests, pushes to `main` and manual
runs, a separate job prepares a locked test host and runs the full Windows gate.
To diagnose failures, distinguish tool preparation from the grouped gate logs.
CI dependencies are separate from the extension's runtime peers.

Default to hardware-free fixtures. Real microphone, playback, inference, downloads
and provider calls require separate scope and consent. Report checks actually run,
their native exit codes, skips and limitations; no non-audio check establishes
physical audio or provider acceptance. Follow the [backend contracts](docs/backends.md)
and preserve opt-in behavior and conversation text.

The optional [explicit STT smoke](https://github.com/AtomHeartFylus/pi-voice-bridge/blob/v0.1.5/scripts/README.md#explicit-stt-smoke) accepts
your own audio, expected text, language and reviewed converter/runtime/model
paths. `--help` is effect-free; an actual smoke runs inference and is outside the
routine non-audio gate. Do not rely on private audio fixtures or local evidence
trees to reproduce a public test.
