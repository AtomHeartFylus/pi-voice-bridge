# Pronunciation lexicon

[lexicon.json](lexicon.json) is the version 1 pronunciation lexicon used by the reference Kokoro adapter for Italian synthesis. Other adapters need not use it. Its `entries` object maps literal terms to objects with `phonemes`, `status`, and `provenance`. Provenance may be a descriptive string or an object recording the spoken form and language. Word keys are lowercase; case matching and preservation of displayed text are responsibilities of the consuming runtime.

The lexicon contains 16 entries: file, JSON, backslash (`\`), roadmap, bug, packaging, setup, cache (spoken as “cash”), GitHub, installation, steering, voice, repository, lock file, lockfile (spoken as “lock file”), and manifest. Each entry has `candidate` status; the phonemes and provenance record the intended spoken forms, not listening approval. No audio is distributed here. Segment phonemization can affect prosody and the tokenizer may filter unsupported characters.
