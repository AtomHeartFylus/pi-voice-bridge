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

The decoder's exact batch grammar rejects a space or tab before LF. The tracked
malformed-frame cases currently use CRLF, so a mutant that strips trailing CR,
space and tab can survive. Add explicit negative cases for `frame + ' ' + LF`
and `frame + '\t' + LF`, retaining existing CRLF and malformed-CR controls.

## Raw output bound

The 2048-code-unit limit is enforced before frame decoding, but the audit found
that removing that check still passed the relevant tracked decoder suites. The
current over-limit fixture also fails JSON parsing, so it does not isolate the
bound. Add a 2049-code-unit output chunk without LF in both single-text and batch
modes: require an immediate kill request and continued exclusive ownership until
actual child closure. Retain the allowed-at-2048 boundary control.

## Batch backend-error classification

The batch decoder correctly maps a compact `{"type":"error"}` frame to reason
`error`, but removing that special case survived the relevant tracked tests.
Add an explicit CRLF batch-error regression. Preserve the count of earlier
acknowledged segments and ownership until close; do not misclassify the backend
failure as a framing error. An engine-free audit probe of the real Python emitter
confirmed `reason: error` with one acknowledged segment when playback failed on
the second segment; that probe is not part of the tracked gate.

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
