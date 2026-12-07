---
name: kokoro-pronunciation
description: "Add or fix a VoiceBridge Kokoro pronunciation override in the version 1 lexicon (resources/pronunciation/lexicon.json). Use for requests like 'add pronunciation for X', 'fix how Kokoro says X', 'aggiungi/correggi la pronuncia di X'."
---

# Kokoro pronunciation entries

Add or change one lexicon entry per requested term, always in the same format.
Do not use this skill for other TTS adapters, speech normalization code, or audio qualification.

## Source root

Resolve the repository root from this skill's location: this file is at
`<root>/.agents/skills/kokoro-pronunciation/SKILL.md`. Confirm that
`<root>/resources/pronunciation/lexicon.json` exists; if not, stop and report.
Never hardcode a workstation path.

## Authoritative sources (read before editing)

- `<root>/resources/pronunciation/README.md` and `lexicon.json`: the format and current entries.
- `<root>/spike/kokoro-speak.py` `load_lexicon` (schema validation) and `synthesize`
  (applies the lexicon only when `language == 'it'`).
- `<root>/spike/kokoro_pronunciation.py` `compile_overrides` / `prepare` / `validate`
  (matching and phoneme-vocabulary validation).

If these disagree with this skill, the current resource README and runtime win; report the discrepancy.

## Canonical v1 entry

Keep top-level `version: 1` and `entries`. Each entry has exactly the keys
`phonemes`, `status`, `provenance`; this existing entry illustrates the complete shape:

```json
{
  "version": 1,
  "entries": {
    "file": {
      "phonemes": "fˈaɪl",
      "status": "candidate",
      "provenance": {
        "kind": "say",
        "text": "file",
        "language": "en-us",
        "note": "English file phoneme override; retained from the cumulative baseline."
      }
    }
  }
}
```

- Key: the literal source term, ASCII-lowercase. Punctuation, symbols (`"\\"`) and
  multiword phrases (`"lock file"`) are valid literal keys; keep them as written.
  Duplicates are an error, including exact JSON duplicates and keys that differ only
  by ASCII case. Matching is case-insensitive (ASCII) with Unicode word boundaries;
  displayed text is never modified.
- `phonemes`: non-empty string whose characters all exist in the Kokoro tokenizer vocabulary.
- `status`: `candidate` for new entries or changed pronunciations. Only explicit user approval after
  listening may set `accepted`; tests and mocks never justify it.
- `provenance`: object with `kind: "say"`, `text` (the intended spoken form, e.g. `Jason`
  for `json`), `language` (source language of that spoken form, e.g. `en-us`), and an optional
  non-empty `note`. It records intent, not proof of generation or listening. Omit `note` unless
  there is real source context.
- `candidate` is not an inactive state: the runtime applies candidate entries too.

## Workflow

1. Identify term, intended spoken form, language and whether this adds or replaces. Ask only
   if these are materially ambiguous (e.g. an existing key would be replaced without clear intent).
   Otherwise proceed; per-word edits need no extra approval.
2. Obtain phonemes only from (a) phonemes the user supplied, or (b) an already installed,
   reviewed local tokenizer used non-audibly (phonemize text, no synthesis). Never invent IPA.
   Never run `spike/kokoro-speak.py`: it can synthesize. The current
   `kokoro_pronunciation.py` is import-pure and has no synthesis CLI; do not restore
   historical private-fixture synthesis entry points. If no phoneme source exists,
   stop with a blocker: do not install, download, infer with a model, or play audio.
3. Edit only the requested key in `lexicon.json`, preserving existing entries, order, user
   edits and 2-space JSON formatting. No normalization or extra words. If the key exists with
   identical content, change nothing (no duplicate on repeat); if it differs, replace only on
   clear intent.
4. Update the exact key/provenance expectations and positive text fixture in
   `tests/test_kokoro_speak.py` (`test_shipped_lexicon_has_uniform_provenance`,
   `test_shipped_lexicon_is_used_case_insensitively_without_mutating_text`), plus the README's
   entry count and list. Keep coverage of every existing entry; never weaken these checks.
   Add case, word-boundary or multiword coverage as relevant, preserving source/display text.

## Checks (no dependencies, no audio)

From the repository root (replace `<root>` with that checkout's absolute path):

```powershell
$testPython = if ($env:PI_VOICE_TEST_PYTHON) { $env:PI_VOICE_TEST_PYTHON } else { 'python' }
& $testPython -B -m unittest discover -s "<root>/tests" -p "test_kokoro_speak.py"
if ($LASTEXITCODE -ne 0) { throw 'Kokoro adapter tests failed' }
& $testPython -B -m unittest discover -s "<root>/tests" -p "test_kokoro_pronunciation.py"
if ($LASTEXITCODE -ne 0) { throw 'Pronunciation tests failed' }
```

Keep each command's own exit status; do not pipe it. Mock tests prove format and matching,
not acoustic quality.

## Report per word

Literal key; say text and language; phonemes source (user-supplied or which tokenizer);
status; files changed; checks with exit codes; listened: no (unless the user states otherwise).
State anything not done, such as audition needed before `accepted`.
