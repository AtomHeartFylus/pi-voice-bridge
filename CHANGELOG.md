# Changelog

## Unreleased

- The setup wizard now suggests `voice-bridge/stt-runtime` and
  `voice-bridge/kokoro` under the Pi agent directory for new reference
  installations. Upgrading does not move files or rewrite saved paths.
  If a backend lives inside the package, [switch to a stable location](docs/configuration.md#where-new-reference-installations-go)
  before removing the old copy.
- Suggest `/voice-bridge config` once per loaded extension in the interactive
  terminal when an enabled reference backend uses package defaults and a default
  model or Python executable is missing. This check covers only packages on the
  Windows system drive and skips custom adapters, commands and configured
  locations. Capture failures now point to `/voice-bridge doctor`; no automatic
  setup or audio test is performed.

## 0.1.5 — 2026-12-17

- Reorganize `/voice-settings` by task: Voice input, Spoken replies, Optional
  workflows, Advanced backends and About. Each setting shows what it does, its
  value in use, its saved preference and any unsaved change; **Review and save**
  lists only your changes before writing. **Use startup value** replaces the
  former INHERIT label and previews the resulting value.
- For the reader and remote-control permissions, the setting detail now states
  whether this Pi process is selected by its launch flag, not only the saved
  permission.
- Behavior change: only auto-send and recording-limit choices reviewed and saved
  in the current dialog (settings or setup wizard) apply to the next capture.
  Concurrent edits to those fields made elsewhere are still merged into the file
  but stay inactive until a preference reload or a new Pi process.
- When a change to automatic sending would make the next capture be sent
  automatically, Review says so, including **Use startup value** while another
  part of the draft configuration is still invalid. If that startup value cannot
  be determined, Review warns that the capture may be submitted without review.
- When the voice runtime is not active, settings say so and describe changes as
  reload/restart-only.
- Fix the optional reader stalling on a final that contains control characters
  (for example raw terminal colour codes, vertical tab or form feed) or
  ill-formed Unicode. Such a final is now checked as a whole when it arrives and
  skipped with a notice that does not echo it. It never evicts another queued
  reply or waits for attribution; later finals play and the conversation text is
  unchanged. Previously `/voice resume` retried the same final and every later
  final stayed queued.
- Add `pipeline` to the reference Italian Kokoro lexicon (29 entries). Like the
  other entries it is a candidate, not a listening-approved pronunciation.
- Qualify Pi 1.10.0 as the non-audio test baseline: the Windows gate admits it,
  and both real Pi API probes and the complete gate pass on it. Admitted host
  versions now live in one list in `scripts/verify-windows.mjs`.

## 0.1.4

- Accept LF and Windows CRLF speech-protocol frame terminators, including split
  terminators, without relaxing batch payload grammar, output bounds, ordered
  playback acknowledgements or ownership until child closure.
- Add framing regressions for valid, malformed, truncated and cancelled batches.
- Extend the reference Italian Kokoro lexicon from 16 to 28 technical terms, with
  case-insensitive matching, word-boundary regressions and unchanged display text.
  New pronunciations remain candidates, not listening-approved entries.

## 0.1.3

- Make the optional final-response reader and Windows remote control usable in
  ordinary Pi sessions without a persona or coordination extension. Reader
  permission and explicit process selection remain separate opt-ins: reading
  requires restarting with raw `--voice-reader on`; saved ON plus `/reload` alone
  cannot select an unflagged process, and saved OFF wins. Selection survives
  conversation switches within that process; no in-session activation toggle.
- Introduce `--voice-reader` / `finalReaderEnabled` and `--voice-control` /
  `remoteControlEnabled`. Legacy persona-scoped mode values remain readable but
  inert; they never grant broader reading or control consent.
- Let current-branch finals overtake foreign-held finals without moving text
  between contexts. Bound each reader/collector queue to 64 replies and 262,144
  UTF-16 text units, with visible oldest-waiting eviction or whole-final rejection;
  never evict active playback or truncate conversation text. Bound recent dedup
  history to 512 anchors per module; this is not permanent exactly-once delivery.
- Remove built-in personal coordination/completion protocols and their special
  exceptions while preserving session/branch/editor freshness, attributed ordinary
  replies, explicit cancellation and confirmed audio/process ownership.
- Keep Pi's Esc interrupt available when the reader has only paused, held or
  awaiting-provenance work; only an active reader speech operation consumes it.
  Wake eligible speech after settings, diagnostics or setup closes, without
  clearing voluntary or safety holds.
- Add reviewed English and Italian reference-backend wizard presets, with English
  listed first for a new backend. Preserve existing choices and the reference
  adapters' Italian fallback when no language option is supplied.
- Add theme-neutral native listening, processing and speaking activity widgets,
  driven by acknowledged states rather than measured audio levels.
- Improve npm-first installation and usage documentation; add actual-Pi UI demos
  with explicit simulated-audio/model disclosures.
- Make the developer STT smoke accept explicit portable inputs and remove legacy
  private-evidence synthesis code from the distributed pronunciation module.
- Extend the technical pronunciation lexicon and retain candidate/listening
  provenance separately from automated format and matching checks.

## 0.1.2

- Opt-in capture with review/edit of an unsent draft, cancellation and attributed
  spoken replies; automatic sending is separate and off by default.
- Replaceable speech adapters, reference local engines, guided consent-first setup,
  static diagnostics and user-scoped persistent settings.
- Optional busy steering, reader and Windows remote control; ordinary reply speech
  remains distinct from the optional reader.
- Local dictation remains a review-required attributed draft after an optional
  remote-control receiver failure; stale-context and cancellation guards remain.
- Capture stops the actual playback owner and waits for closure; closing settings
  wakes eligible queued speech without clearing user or safety holds.
- Backend reconfiguration distinguishes Keep/Edit/Clear/Inherit and checks reviewed
  inputs before side effects and saving. TTS-only setup discloses its trigger limits.
- Bounded long-reply speech without silently truncating the displayed conversation,
  with interruption and playback ownership safeguards.
- Offline package/loader and non-audio regression tooling for the documented
  Windows qualification matrix.

Non-audio qualification does not establish physical-audio, provisioning or
provider acceptance.
