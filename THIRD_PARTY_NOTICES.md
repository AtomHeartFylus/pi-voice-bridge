# Third-party components

The MIT license in LICENSE covers VoiceBridge's own code and documentation,
Copyright (c) 2026 Filippo Milanoli Turlotte. It does not relicense third-party
software, model weights, voice data or generated audio.

The VoiceBridge source package excludes native dependencies, Python wheels,
model weights, voice data, recordings and prebuilt executables. Installing runtime
prerequisites is a separate, explicit operation. Retain the upstream notices and
review the exact artifacts' licenses before redistributing any runtime bundle.
This is not a legal clearance of a combined runtime distribution.

## Node runtime dependencies (installed separately)

The following local package manifests declare MIT; this is metadata evidence for
these exact versions, not verification of every transitive bundled component:

| Package | Version | Upstream |
| --- | --- | --- |
| @handy-computer/recorder and recorder-win32-x64-msvc | 0.2.2 | https://github.com/handy-computer/handy-recorder |
| transcribe-cpp and @transcribe-cpp/win32-x64-cpu-vulkan | 0.4.2 | https://github.com/handy-computer/transcribe.cpp |
| koffi and @koromix/koffi-win32-x64 | 3.3.8 | https://github.com/Koromix/koffi |

Pi is supplied by the user, not bundled or relicensed here:
https://github.com/earendil-works/pi .

## Python engines, phonemization, models and voices

Kokoro ONNX, ONNX Runtime, NumPy, phonemizer and eSpeak NG are separate runtime
prerequisites. Inspect their upstream distributions and included license files.
In the local tested environment ONNX Runtime 1.32.0 declares MIT; NumPy 2.4.6
lists BSD-3-Clause AND 0BSD AND MIT AND Zlib AND CC0-1.0. Phonemizer 3.6.0
includes a GNU GPL license. eSpeak NG also has GPL licensing obligations;
the local espeakng-loader 0.2.4 metadata does not declare a license, so do not
infer a permissive license for its bundled library/data. Kokoro-onnx 0.6.1
metadata likewise does not supply a license field. Review upstream licenses:

- https://github.com/thewh1teagle/kokoro-onnx
- https://github.com/thewh1teagle/espeakng-loader
- https://github.com/espeak-ng/espeak-ng
- https://github.com/bootphon/phonemizer
- https://github.com/microsoft/onnxruntime
- https://numpy.org/doc/stable/license.html

Kokoro weights and the im_nicola voice, Whisper GGUF weights and Silero VAD
weights are NOT included. Their source/model cards and exact download artifacts
have independent terms; a matching checksum proves file identity, not license
permission. Consult the model sources in the installation guide and retain their
license/model-card notices when acquiring or redistributing them. No permission
to redistribute weights or voices is implied by this package's MIT license.
