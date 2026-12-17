# Documentation map

This directory separates current product guidance from development planning and
private historical evidence. Start with the project [README](../README.md).

## Current product guides

| Document | Use it for |
| --- | --- |
| [installation.md](installation.md) | Prerequisites, supported matrix, package registration/removal and verification commands. |
| [voice-workflow.md](voice-workflow.md) | Everyday capture/review/listening, cancellation and optional remote-control operation. |
| [configuration.md](configuration.md) | Guided setup, explicit consent, static checks, activation and recovery. |
| [backends.md](backends.md) | Replaceable STT/TTS contracts, options, trust and privacy boundaries. |
| [voice-settings.md](voice-settings.md) | User-scoped preferences, precedence, concurrent edits and reload semantics. |
| [voice-steering.md](voice-steering.md) | Optional dictation while Pi is working. |
| [voice-reader.md](voice-reader.md) | Optional final-response reader, queues, interruption and resumption. |
| [Pronunciation resources](../resources/pronunciation/README.md) | Reference Italian lexicon and candidate-versus-accepted pronunciation status. |
| [Third-party notices](../THIRD_PARTY_NOTICES.md) | Separate engine, model and voice licensing considerations. |

## Development

- [Repository instructions](../AGENTS.md): architecture, invariants and safe development workflow.
- [Voice turn timing](voice-turn-timing.md): hardware-free measurement boundaries and comparison protocol.
- [Developer tools](../scripts/README.md): distinguish static checks, test gates and optional native builders.
- [Runtime and retained experiments](../spike/README.md): understand the mixed historical `spike/` directory without moving the shipped runtime.

Documentation for shipped behavior must describe what exists. Keep proposals and
unqualified features labelled as such; a passing static check does not prove audio.
The package allowlist, not this index, determines which documents ship through npm.

## Local history and evidence

`docs/evidence/` is ignored private working material and may not exist in a fresh
checkout. It contains qualification reports and historical observations, not a
second set of current installation instructions. Do not edit old receipts to make
them describe newer code or assume their authorizations still apply.

The conservative cleanup archive is under
`docs/evidence/archive/legacy-material-2026-11-25/` when present locally. Its own
README and manifest explain what moved, why, the original paths and byte hashes.
Original notes and one-off tools are retained unchanged; historical relative links
and executable paths are not guaranteed to work from the archive. Use the current
guides above instead. Archive contents are not automatically suitable for publishing.

Do not delete evidence, frozen packages, local runtimes or user recordings merely
because they are ignored. Their retention and active ownership must be checked
separately from reorganizing public documentation.
