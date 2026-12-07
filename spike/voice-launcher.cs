using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Drawing;
using System.Windows.Forms;

internal static class VoiceLauncher {
#if TOGGLE
    private const string Verb = "toggle";
#elif CANCEL
    private const string Verb = "cancel";
#else
#error A fixed verb is required
#endif

    // Windows CommandLineToArgvW-compatible quoting, including trailing backslashes.
    private static string Quote(string value) {
        StringBuilder result = new StringBuilder("\"");
        int slashes = 0;
        foreach (char ch in value) {
            if (ch == '\\') { slashes++; continue; }
            if (ch == '"') {
                result.Append('\\', slashes * 2 + 1);
                result.Append('"');
            } else {
                result.Append('\\', slashes);
                result.Append(ch);
            }
            slashes = 0;
        }
        result.Append('\\', slashes * 2);
        result.Append('"');
        return result.ToString();
    }

    private static bool ValidConfig() {
        return (Verb == "toggle" || Verb == "cancel") &&
            Path.IsPathRooted(BuildConfig.Node) && Path.IsPathRooted(BuildConfig.Client) &&
            File.Exists(BuildConfig.Node) && File.Exists(BuildConfig.Client);
    }

    private static int ReportFailure(int code) {
        try {
            using (NotifyIcon notice = new NotifyIcon())
            using (System.Windows.Forms.Timer lifetime = new System.Windows.Forms.Timer()) {
                notice.Icon = SystemIcons.Warning;
                notice.Text = "Pi VoiceBridge voice";
                notice.Visible = true;
                string message = (code == 3 || code == 124)
                    ? "Outcome not confirmed. Check Pi before retrying the command."
                    : "Voice control is unavailable. Start Pi with --voice-control on and check that session is ready.";
                lifetime.Interval = 3500;
                lifetime.Tick += delegate { Application.ExitThread(); };
                lifetime.Start();
                notice.ShowBalloonTip(3000, "Pi VoiceBridge", message, ToolTipIcon.Warning);
                Application.Run();
                notice.Visible = false;
            }
        } catch { /* Notification settings may suppress the non-focusing notice. */ }
        return code;
    }

    [STAThread]
    private static int Main(string[] args) {
        try {
            if (args.Length == 1 && args[0] == "--self-test") return ValidConfig() ? 0 : 1;
            if (args.Length != 0) return 1;
            if (!ValidConfig()) return ReportFailure(1);
            ProcessStartInfo start = new ProcessStartInfo {
                FileName = BuildConfig.Node,
                Arguments = Quote(BuildConfig.Client) + " " + Verb,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true
            };
            using (Process child = new Process()) {
                child.StartInfo = start;
                child.OutputDataReceived += delegate { };
                child.ErrorDataReceived += delegate { };
                if (!child.Start()) return ReportFailure(1);
                child.BeginOutputReadLine();
                child.BeginErrorReadLine();
                if (!child.WaitForExit(45000)) {
                    try { child.Kill(); } catch (InvalidOperationException) { }
                    return ReportFailure(124);
                }
                return child.ExitCode == 0 ? 0 : ReportFailure(child.ExitCode);
            }
        } catch (Exception) { return ReportFailure(1); }
    }
}
