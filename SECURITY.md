# Security

Report vulnerabilities only through GitHub private vulnerability reporting: open the
repository's **Security** tab and select **Report a vulnerability**. If the button
is unavailable, do not disclose vulnerability details
in a public issue or elsewhere; wait until private reporting is available. Do not
include credentials or sensitive recordings unless a secure method has been agreed.
There is no response-time commitment.

VoiceBridge extensions and adapters execute with your user permissions. Virtual
environments and directories are not OS sandboxes; review code and dependencies before
use. Custom adapters may send audio or text to services. Reference speech processing
is local, but a transcript sent to Pi follows its configured conversation provider.
Review provider and adapter data handling before use. Options and arguments are not
credential storage.

Recording, downloads, playback and provider submission have separate consent
boundaries. Loading the extension or opening settings does not start recording,
install engines or play audio. Auto-send and the reader are separately opt-in;
review saved settings as they may override bootstrap flags.

For ordinary public issues, remove credentials, raw audio, transcripts, personal
information and sensitive paths from reports and logs. See [backend trust and data
flow](docs/backends.md) and [contributing](CONTRIBUTING.md).
