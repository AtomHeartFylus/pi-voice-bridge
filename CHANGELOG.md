# Changelog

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
