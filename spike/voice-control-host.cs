using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using Microsoft.Win32.SafeHandles;

// Fixed local control transport. This is not a boundary against code running as the
// same user or an administrator. No application commands are executed here.
static class VoiceControlHost {
    const string Id = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
    static readonly Regex Suffix = new Regex("^probe-" + Id + "$", RegexOptions.CultureInvariant);
    static readonly Regex Request = new Regex("^\\{\"version\":1,\"requestId\":\"(" + Id + ")\",\"action\":\"(toggle|cancel|status)\"\\}\\n$", RegexOptions.CultureInvariant);
    static readonly Regex Response = new Regex("^\\{\"version\":1,\"requestId\":\"(" + Id + ")\",\"status\":\"(idle|preparing|recording|finishing|processing|speaking|cancel-requested|busy|unavailable|error|timeout)\"\\}\\n$", RegexOptions.CultureInvariant);
    static readonly object Gate = new object(), OutGate = new object();
    static readonly Dictionary<string, TaskCompletionSource<byte[]>> Pending = new Dictionary<string, TaskCompletionSource<byte[]>>();
    static readonly HashSet<NamedPipeServerStream> Streams = new HashSet<NamedPipeServerStream>();
    static bool stopping;
    static string sid, pipeName;
    static byte[] descriptor;
    static readonly CancellationTokenSource Shutdown = new CancellationTokenSource();

    [StructLayout(LayoutKind.Sequential)] struct SecurityAttributes { public int nLength; public IntPtr lpSecurityDescriptor; public int bInheritHandle; }
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern SafePipeHandle CreateNamedPipeW(string name, uint openMode, uint pipeMode, uint maxInstances, uint outSize, uint inSize, uint timeout, ref SecurityAttributes sa);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern SafePipeHandle CreateFileW(string name, uint access, uint share, IntPtr sa, uint creation, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetNamedPipeServerProcessId(SafePipeHandle pipe, out uint pid);
    [DllImport("kernel32.dll", SetLastError=true)] static extern SafeProcessHandle OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("advapi32.dll", SetLastError=true)] static extern bool OpenProcessToken(SafeProcessHandle process, uint access, out SafeAccessTokenHandle token);
    // SafeAccessTokenHandle is not present on all Framework reference assemblies.
    sealed class SafeAccessTokenHandle : SafeHandleZeroOrMinusOneIsInvalid { public SafeAccessTokenHandle() : base(true) {} protected override bool ReleaseHandle() { return CloseHandle(handle); } }
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool CloseHandle(IntPtr h);

    static void Emit(string line) { lock (OutGate) { Console.Out.Write(line); Console.Out.Write('\n'); Console.Out.Flush(); } }
    static string PathName { get { return @"\\.\pipe\" + pipeName; } }
    static void Setup(string suffix) {
        sid = WindowsIdentity.GetCurrent().User.Value;
        byte[] digest; using (var sha = SHA256.Create()) digest = sha.ComputeHash(Encoding.UTF8.GetBytes(sid));
        var hex = new StringBuilder(); foreach (byte b in digest) hex.Append(b.ToString("x2"));
        pipeName = "pi-voice-control-" + hex.ToString() + (suffix == null ? "" : "-" + suffix);
        var sd = new RawSecurityDescriptor("D:P(A;;GA;;;" + sid + ")(A;;GA;;;SY)");
        descriptor = new byte[sd.BinaryLength]; sd.GetBinaryForm(descriptor, 0);
    }
    static NamedPipeServerStream NewListener(bool first) {
        var pin = GCHandle.Alloc(descriptor, GCHandleType.Pinned);
        try {
            var sa = new SecurityAttributes { nLength = Marshal.SizeOf(typeof(SecurityAttributes)), lpSecurityDescriptor = pin.AddrOfPinnedObject(), bInheritHandle = 0 };
            // READ_CONTROL is not a supported CreateNamedPipe open-mode flag.
            // Duplex supplies the normal server access; FIRST is used only once.
            var h = CreateNamedPipeW(PathName, 3u | 0x40000000u | (first ? 0x80000u : 0), 8, 8, 512, 512, 0, ref sa);
            if (h.IsInvalid) { int e = Marshal.GetLastWin32Error(); h.Dispose(); throw new System.ComponentModel.Win32Exception(e); }
            try { return new NamedPipeServerStream(PipeDirection.InOut, true, false, h); } catch { h.Dispose(); throw; }
        } finally { pin.Free(); }
    }
    static void CheckAcl(NamedPipeServerStream pipe) {
        PipeSecurity acl = pipe.GetAccessControl();
        if (!acl.AreAccessRulesProtected) throw new Exception("unprotected ACL");
        var rules = acl.GetAccessRules(true, true, typeof(SecurityIdentifier));
        bool user = false, system = false;
        foreach (PipeAccessRule rule in rules) {
            string who = rule.IdentityReference.Value;
            if (rule.IsInherited || rule.AccessControlType != AccessControlType.Allow || (who != sid && who != "S-1-5-18")) throw new Exception("unexpected ACL");
            if ((rule.PipeAccessRights & PipeAccessRights.FullControl) != PipeAccessRights.FullControl) throw new Exception("incomplete ACL");
            if (who == sid) user = true; if (who == "S-1-5-18") system = true;
        }
        if (!user || !system) throw new Exception("missing ACL entry");
    }
    static async Task<byte[]> Line(Stream stream, int maximum, CancellationToken token) {
        var result = new MemoryStream(); var one = new byte[1];
        while (result.Length < maximum) {
            int n = await stream.ReadAsync(one, 0, 1, token).ConfigureAwait(false);
            if (n == 0) return result.Length == 0 ? null : throwInvalid();
            result.WriteByte(one[0]); if (one[0] == 10) return result.ToArray();
        }
        throw new InvalidDataException();
    }
    static byte[] throwInvalid() { throw new InvalidDataException(); }
    static string Ascii(byte[] bytes) { if (bytes == null) throw new InvalidDataException(); foreach (byte b in bytes) if (b > 127) throw new InvalidDataException(); return Encoding.ASCII.GetString(bytes); }
    static Match Parse(Regex r, byte[] b) { var m = r.Match(Ascii(b)); if (!m.Success) throw new InvalidDataException(); return m; }
    static byte[] ResponseFor(string id, string status) { return Encoding.ASCII.GetBytes("{\"version\":1,\"requestId\":\"" + id + "\",\"status\":\"" + status + "\"}\n"); }
    static void Stop() {
        lock (Gate) {
            if (stopping) return;
            stopping = true;
            // Disposal/cancellation may run continuations inline: iterate snapshots.
            var streams = new List<NamedPipeServerStream>(Streams);
            var pending = new List<TaskCompletionSource<byte[]>>(Pending.Values);
            Shutdown.Cancel();
            foreach (var s in streams) s.Dispose();
            foreach (var p in pending) p.TrySetCanceled();
        }
    }
    static async Task ParentInput() {
        try {
            var input = Console.OpenStandardInput();
            while (true) {
                byte[] line = await Line(input, 1025, Shutdown.Token).ConfigureAwait(false);
                if (line == null) break;
                var serializer = new JavaScriptSerializer { MaxJsonLength = 1024, RecursionLimit = 3 };
                var obj = serializer.DeserializeObject(Ascii(line).TrimEnd('\n')) as Dictionary<string, object>;
                if (obj == null || obj.Count != 3 || !obj.ContainsKey("kind") || !obj.ContainsKey("id") || !obj.ContainsKey("frame") || !(obj["kind"] is string) || (string)obj["kind"] != "reply" || !(obj["id"] is string) || !(obj["frame"] is string)) throw new InvalidDataException();
                string id = (string)obj["id"], frame = (string)obj["frame"];
                if (!Regex.IsMatch(id, "^" + Id + "$", RegexOptions.CultureInvariant)) throw new InvalidDataException();
                byte[] data = Convert.FromBase64String(frame);
                if (data.Length > 512 || Convert.ToBase64String(data) != frame) throw new InvalidDataException();
                Parse(Response, data);
                lock (Gate) { TaskCompletionSource<byte[]> t; if (Pending.TryGetValue(id, out t)) t.TrySetResult(data); }
            }
        } catch { } finally { Stop(); }
    }
    static async Task ServeConnection(NamedPipeServerStream pipe) {
        string conn = null; bool notified = false, replied = false;
        try {
            byte[] request;
            using (var readDeadline = CancellationTokenSource.CreateLinkedTokenSource(Shutdown.Token)) {
                readDeadline.CancelAfter(1500);
                // Disposing the stream guarantees cancellation even on Framework pipe implementations.
                using (readDeadline.Token.Register(() => pipe.Dispose())) request = await Line(pipe, 512, readDeadline.Token).ConfigureAwait(false);
            }
            string requestId = Parse(Request, request).Groups[1].Value;
            conn = Guid.NewGuid().ToString(); var tcs = new TaskCompletionSource<byte[]>();
            lock (Gate) {
                if (stopping) return;
                Pending.Add(conn, tcs);
                Emit("{\"kind\":\"request\",\"id\":\"" + conn + "\",\"frame\":\"" + Convert.ToBase64String(request) + "\"}"); notified = true;
            }
            using (var timeout = CancellationTokenSource.CreateLinkedTokenSource(Shutdown.Token)) {
                timeout.CancelAfter(30000);
                var one = new byte[1];
                Task<int> peer = pipe.ReadAsync(one, 0, 1, timeout.Token);
                Task delay = Task.Delay(Timeout.Infinite, timeout.Token);
                Task winner = await Task.WhenAny(tcs.Task, peer, delay).ConfigureAwait(false);
                if (winner != tcs.Task) return;
                byte[] response = await tcs.Task.ConfigureAwait(false);
                if (Parse(Response, response).Groups[1].Value != requestId) throw new InvalidDataException();
                // A simultaneously disconnected or protocol-violating peer wins over reply.
                if (peer.IsCompleted) return;
                await pipe.WriteAsync(response, 0, response.Length, timeout.Token).ConfigureAwait(false);
                await pipe.FlushAsync(timeout.Token).ConfigureAwait(false); replied = true;
            }
        } catch { } finally {
            lock (Gate) { if (conn != null) Pending.Remove(conn); Streams.Remove(pipe); if (notified && !replied && !stopping) Emit("{\"kind\":\"cancel\",\"id\":\"" + conn + "\"}"); }
            pipe.Dispose();
        }
    }
    static async Task Server() {
        var slots = new SemaphoreSlim(7, 7); NamedPipeServerStream listener = null;
        try {
            lock (Gate) { listener = NewListener(true); Streams.Add(listener); CheckAcl(listener); Emit("{\"kind\":\"ready\"}"); }
            var input = ParentInput();
            while (!Shutdown.IsCancellationRequested) {
                await slots.WaitAsync(Shutdown.Token).ConfigureAwait(false);
                await listener.WaitForConnectionAsync(Shutdown.Token).ConfigureAwait(false);
                NamedPipeServerStream connected = listener;
                lock (Gate) {
                    if (stopping) break;
                    listener = NewListener(false); Streams.Add(listener);
                }
                var task = ServeConnection(connected);
                task.ContinueWith(t => slots.Release(), TaskScheduler.Default);
            }
            await input.ConfigureAwait(false);
        } catch (OperationCanceledException) {
            if (!Shutdown.IsCancellationRequested) throw;
        } catch (ObjectDisposedException) {
            if (!Shutdown.IsCancellationRequested) throw;
        } finally { Stop(); }
    }
    static void VerifyServer(SafePipeHandle h) {
        uint pid; if (!GetNamedPipeServerProcessId(h, out pid)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
        using (var process = OpenProcess(0x1000, false, pid)) {
            if (process.IsInvalid) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
            SafeAccessTokenHandle token;
            if (!OpenProcessToken(process, 8, out token)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
            using (token) using (var identity = new WindowsIdentity(token.DangerousGetHandle())) if (identity.User.Value != sid) throw new UnauthorizedAccessException();
        }
    }
    static async Task Client() {
        var input = Console.OpenStandardInput(); byte[] frame = await Line(input, 512, CancellationToken.None).ConfigureAwait(false);
        string id = Parse(Request, frame).Groups[1].Value;
        byte[] extra = new byte[1]; if (await input.ReadAsync(extra, 0, 1).ConfigureAwait(false) != 0) throw new InvalidDataException();
        using (var deadline = new CancellationTokenSource(35000)) {
            var h = CreateFileW(PathName, 0xc0000000, 0, IntPtr.Zero, 3, 0x40000000 | 0x100000 | 0x10000, IntPtr.Zero);
            if (h.IsInvalid) {
                int error = Marshal.GetLastWin32Error(); h.Dispose();
                if (error != 2 && error != 231) throw new System.ComponentModel.Win32Exception(error);
                byte[] outcome = ResponseFor(id, error == 231 ? "busy" : "unavailable"); Console.OpenStandardOutput().Write(outcome, 0, outcome.Length); return;
            }
            using (h) {
                VerifyServer(h);
                using (var pipe = new NamedPipeClientStream(PipeDirection.InOut, true, true, h))
                using (deadline.Token.Register(() => pipe.Dispose())) {
                    byte[] response;
                    try {
                        await pipe.WriteAsync(frame, 0, frame.Length, deadline.Token).ConfigureAwait(false);
                        await pipe.FlushAsync(deadline.Token).ConfigureAwait(false);
                        response = await Line(pipe, 512, deadline.Token).ConfigureAwait(false);
                    } catch { if (!deadline.IsCancellationRequested) throw; response = ResponseFor(id, "timeout"); }
                    if (Parse(Response, response).Groups[1].Value != id) throw new InvalidDataException();
                    var output = Console.OpenStandardOutput(); await output.WriteAsync(response, 0, response.Length).ConfigureAwait(false); await output.FlushAsync().ConfigureAwait(false);
                }
            }
        }
    }
    static int Main(string[] args) {
        try {
            if (!Environment.Is64BitProcess || args.Length < 1 || args.Length > 2 || (args[0] != "server" && args[0] != "client") || (args.Length == 2 && !Suffix.IsMatch(args[1]))) return 1;
            Setup(args.Length == 2 ? args[1] : null);
            if (args[0] == "server") Server().GetAwaiter().GetResult(); else Client().GetAwaiter().GetResult();
            return 0;
        } catch (Exception e) { Console.Error.WriteLine(e.ToString()); return 1; }
    }
}
