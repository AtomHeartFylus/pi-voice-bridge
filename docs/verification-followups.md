# Verification follow-ups

This record tracks open items and regression coverage from the 0.1.4 release
audit. It is not a list of release blockers or permission to run engines or
audio. The non-audio gate does not establish physical audibility.

## Real Python emission into the Node speech decoder

The [composition regression](../tests/test_speech_composition.py) runs in
Python discovery. Node starts a real Python child and passes multilingual
segments over stdin. The shipped Python `run` / `emit` / `print` path writes
to a pipe consumed by `startSpeechSegments`, including Windows CRLF framing.
Only engine construction, synthesis and playback are simulated.

The test checks the exact frames and progress for three successful segments
and for a playback failure at each of the three positions. Only earlier
segments are acknowledged on failure. Neither a terminal frame nor process exit may
release the speech slot before child close. Handwritten decoder fixtures
remain useful for controlled fragmentation and malformed inputs.

## Batch whitespace before an LF terminator

[Decoder regressions](../tests/response-speech.test.js) now reject a space
or tab immediately before LF in batch mode. They also retain the CRLF and
malformed-CR controls. A decoder that treats a trailing space or tab like
the optional CR must fail these LF cases.

## Raw output bound

Both single-text and batch tests allow 2048 code units without LF to remain
pending but require an immediate kill request for a 2049-unit chunk without
LF. No JSON parsing is needed to trigger the bound. A kill request does not
release the speech slot: the tests require actual child closure.

## Batch backend-error classification

A compact `{"type":"error"}` frame with CRLF after one acknowledged segment
must produce `reason: error`, not a protocol error. The decoder tests retain
that first acknowledgement, reject overlapping work and wait for close.

## Independent phoneme-vocabulary oracle

The tracked lexicon tests construct a mock vocabulary from the lexicon itself.
They verify matching and text preservation, not compatibility with an independent
reference tokenizer vocabulary. The 0.1.4 audit separately checked all 28 entries
then present against the reviewed reference vocabulary and found no unsupported
characters. The later `pipeline` entry has not been checked against that vocabulary.

Design an independent, reproducible vocabulary check without adding an engine
installation or download to the ordinary gate. Review fixture provenance and
licensing before copying any upstream resource; keep compatibility and listening
approval as distinct claims.

## Explicit frame-terminator documentation

Clarify the [adapter contract](backends.md#status-protocol-and-closure): LF and CRLF
terminators are accepted. In batch mode the exact compact payload grammar means
that only one CR immediately before LF is removed; doubled CR and payload
whitespace remain rejected. Bare CR without LF does not complete a frame.
Single-text decoding remains more permissive for compatibility: JSON parsing can
tolerate extra whitespace, CR and duplicate identical keys. Do not describe the
batch grammar as a new single-text guarantee or silently tighten that behavior.
A change to the shipped contract requires a new artifact identity and affected
requalification; it is deliberately not included in the 0.1.4 artifact.

## Candidate pronunciation listening

All [lexicon entries](../resources/pronunciation/README.md) remain candidates,
and candidate entries are active at runtime. In particular, review the intended
stress and vowel quality of `backend` and `vault` when a separate audio session
is authorized. Automated format, vocabulary and matching checks are not listening
approval; do not change status to accepted without explicit human approval.
