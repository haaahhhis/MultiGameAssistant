/**
 * The background desktop's native helper: one C# program (C# 5 for the
 * .NET Framework's csc.exe, compiled on the user's PC like the desktop
 * helper, together with its AdgWin class). Modes, by the first argument:
 *
 *   -viewer   In the person's session: the window holding the Remote Desktop
 *             control connected to the child session. JSON lines with Node on
 *             stdin/stdout; `call` requests go on to the agent over a named pipe.
 *   -agent    Inside the child session (started there by a one-off scheduled
 *             task): the pipe server answering the desktop operations, starting
 *             programs and sending their output back.
 *   -stdio    The agent's operations over stdin/stdout in this session (tests).
 *   -setup <state.json> / -restore <state.json>
 *             As administrator: turn child sessions on and write the settings
 *             the background desktop needs, recording what was there before;
 *             put it all back.
 *   -check    The environment, as one JSON line.
 *
 * The pipe is the user's alone (no network access); each end checks the other
 * is this same program file, the agent in the child session and the viewer in
 * the session above it.
 *
 * The Remote Desktop ActiveX control (mstscax.dll) is Windows' own; what the
 * helper needs of it is read from its type library at run time. Microsoft's
 * reference: https://learn.microsoft.com/windows/win32/termserv/child-sessions
 * and the IMsRdpExtendedSettings, IMsRdpClientNonScriptable5 and
 * IMsTscAxEvents pages next to it.
 */

/** Replaced by the build's hash before compiling: the pipe's name and the agent's version. */
export const BUILD_PLACEHOLDER = '__ADG_BACKDESK_BUILD__'

export const BACKDESK_REFERENCES = [
  'System.Drawing.dll', 'System.Windows.Forms.dll', 'System.Web.Extensions.dll', 'System.Core.dll', 'Microsoft.CSharp.dll', 'System.Management.dll', 'System.ServiceProcess.dll',
] as const

export const BACKDESK_CS = String.raw`
using System;
using System.Collections;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.IO.Pipes;
using System.Management;
using System.Runtime.InteropServices;
using ComTypes = System.Runtime.InteropServices.ComTypes;
using System.Security.AccessControl;
using System.Security.Principal;
using System.ServiceProcess;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

public static class BdProgram {
  public const string Build = "__ADG_BACKDESK_BUILD__";

  [STAThread]
  public static int Main(string[] args) {
    string mode = args.Length == 0 ? "" : args[0].ToLowerInvariant();
    try {
      if (mode == "-viewer") return BdViewer.Run();
      if (mode == "-agent") return BdAgent.Run();
      if (mode == "-stdio") return BdAgent.RunStdio();
      if (mode == "-setup" && args.Length > 1) return BdSetup.Apply(args[1]);
      if (mode == "-restore" && args.Length > 1) return BdSetup.Restore(args[1]);
      if (mode == "-allowblank" && args.Length > 2) return BdSetup.AllowBlank(args[1], args[2] == "1");
      if (mode == "-check") { BdIO.WriteStdout(BdCheck.Collect()); return 0; }
      return 2;
    } catch (Exception ex) {
      BdLog.Write(mode + " failed: " + ex);
      return 1;
    }
  }
}

/** Where the helper writes what happened inside it: next to the program (the app's data folder). */
static class BdLog {
  static readonly object gate = new object();
  public static void Write(string message) {
    try {
      string dir = Path.GetDirectoryName(Application.ExecutablePath);
      string file = Path.Combine(dir, "backdesk-native.log");
      lock (gate) {
        var info = new FileInfo(file);
        if (info.Exists && info.Length > 2 * 1024 * 1024) File.Delete(file);
        File.AppendAllText(file, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff", CultureInfo.InvariantCulture) + " [" + Process.GetCurrentProcess().SessionId + "] " + message + Environment.NewLine, new UTF8Encoding(true)); // a BOM on a new file only: PowerShell 5.1 reads it as UTF-8
      }
    } catch { }
  }
}

static class BdJson {
  [ThreadStatic] static JavaScriptSerializer cached;
  static JavaScriptSerializer S {
    get {
      if (cached == null) { cached = new JavaScriptSerializer(); cached.MaxJsonLength = int.MaxValue; cached.RecursionLimit = 64; }
      return cached;
    }
  }
  public static Dictionary<string, object> Parse(string text) { return S.DeserializeObject(text) as Dictionary<string, object>; }
  public static string Write(object value) { return S.Serialize(value); }
  public static string Str(Dictionary<string, object> d, string key) {
    object v;
    return d != null && d.TryGetValue(key, out v) && v != null ? Convert.ToString(v, CultureInfo.InvariantCulture) : null;
  }
  public static long Long(Dictionary<string, object> d, string key, long fallback) {
    object v;
    if (d == null || !d.TryGetValue(key, out v) || v == null) return fallback;
    return Convert.ToInt64(v, CultureInfo.InvariantCulture);
  }
  public static bool Bool(Dictionary<string, object> d, string key) {
    object v;
    return d != null && d.TryGetValue(key, out v) && v is bool && (bool)v;
  }
  public static long[] Longs(Dictionary<string, object> d, string key) {
    object v;
    var list = new List<long>();
    if (d != null && d.TryGetValue(key, out v) && v is IEnumerable && !(v is string)) foreach (object item in (IEnumerable)v) list.Add(Convert.ToInt64(item, CultureInfo.InvariantCulture));
    return list.ToArray();
  }
  public static Dictionary<string, object> Obj(Dictionary<string, object> d, string key) {
    object v;
    return d != null && d.TryGetValue(key, out v) ? v as Dictionary<string, object> : null;
  }
}

/** JSON lines over a pair of streams; writes from several threads come out whole. */
sealed class BdIO {
  readonly StreamReader reader;
  readonly StreamWriter writer;
  readonly object gate = new object();
  public BdIO(Stream input, Stream output) {
    reader = new StreamReader(input, new UTF8Encoding(false));
    writer = new StreamWriter(output, new UTF8Encoding(false));
  }
  public string Read() { return reader.ReadLine(); }
  public bool Write(object message) { return WriteLine(BdJson.Write(message)); }
  public bool WriteLine(string line) {
    try {
      lock (gate) { writer.Write(line); writer.Write('\n'); writer.Flush(); }
      return true;
    } catch { return false; }
  }
  public static void WriteStdout(object message) {
    var w = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
    w.Write(BdJson.Write(message)); w.Write('\n'); w.Flush();
  }
}

static class BdNative {
  [DllImport("wtsapi32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] public static extern bool WTSEnableChildSessions([MarshalAs(UnmanagedType.Bool)] bool enable);
  [DllImport("wtsapi32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] public static extern bool WTSIsChildSessionsEnabled([MarshalAs(UnmanagedType.Bool)] out bool enabled);
  [DllImport("wtsapi32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] public static extern bool WTSGetChildSessionId(out uint sessionId);
  [DllImport("wtsapi32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] public static extern bool WTSLogoffSession(IntPtr server, uint sessionId, [MarshalAs(UnmanagedType.Bool)] bool wait);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool GetNamedPipeClientProcessId(IntPtr pipe, out uint pid);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool GetNamedPipeServerProcessId(IntPtr pipe, out uint pid);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool QueryFullProcessImageNameW(IntPtr process, uint flags, StringBuilder path, ref uint length);
  [DllImport("kernel32.dll")] public static extern bool ProcessIdToSessionId(uint pid, out uint session);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int index);
  [DllImport("user32.dll")] public static extern bool LockWorkStation();
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern bool LogonUserW(string user, string domain, string password, int type, int provider, out IntPtr token);
  [DllImport("kernel32.dll", EntryPoint = "CloseHandle")] public static extern bool CloseHandlePublic(IntPtr handle);

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct PROCESSENTRY32 {
    public uint dwSize; public uint cntUsage; public uint th32ProcessID; public IntPtr th32DefaultHeapID; public uint th32ModuleID;
    public uint cntThreads; public uint th32ParentProcessID; public int pcPriClassBase; public uint dwFlags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szExeFile;
  }
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32FirstW(IntPtr snapshot, ref PROCESSENTRY32 entry);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32NextW(IntPtr snapshot, ref PROCESSENTRY32 entry);

  public static uint? ChildSessionId() {
    uint id;
    try { if (WTSGetChildSessionId(out id) && id != 0 && id != uint.MaxValue) return id; } catch (EntryPointNotFoundException) { }
    return null;
  }

  [DllImport("wtsapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool WTSQuerySessionInformationW(IntPtr server, uint session, int infoClass, out IntPtr buffer, out uint bytes);
  [DllImport("wtsapi32.dll")] static extern void WTSFreeMemory(IntPtr memory);

  /** The user signed in to a session: "" for a sign-in screen, null when the session is gone. */
  public static string SessionUser(uint session) {
    IntPtr buffer; uint bytes;
    if (!WTSQuerySessionInformationW(IntPtr.Zero, session, 5, out buffer, out bytes)) return null;
    try { return Marshal.PtrToStringUni(buffer) ?? ""; } finally { WTSFreeMemory(buffer); }
  }

  /** A session's connect state (0 active, 1 connected, 4 disconnected ...), -1 when it is gone. */
  public static int SessionState(uint session) {
    IntPtr buffer; uint bytes;
    if (!WTSQuerySessionInformationW(IntPtr.Zero, session, 8, out buffer, out bytes)) return -1;
    try { return Marshal.ReadInt32(buffer); } finally { WTSFreeMemory(buffer); }
  }

  /** A session in words, for the log. */
  public static string SessionText(uint session) {
    string user = SessionUser(session);
    return user == null ? "session " + session + " is gone" : "session " + session + ": user '" + user + "', state " + SessionState(session);
  }

  /** The program file of a process in any session (PROCESS_QUERY_LIMITED_INFORMATION is enough); null when unknown. */
  public static string ProcessPath(uint pid) {
    IntPtr process = OpenProcess(0x1000, false, pid);
    if (process == IntPtr.Zero) return null;
    try {
      for (int capacity = 512; capacity <= 32768; capacity *= 4) {
        var text = new StringBuilder(capacity);
        uint length = (uint)capacity;
        if (QueryFullProcessImageNameW(process, 0, text, ref length)) return text.ToString(0, (int)length);
        if (Marshal.GetLastWin32Error() != 122) return null; // only ERROR_INSUFFICIENT_BUFFER is worth a bigger try
      }
      return null;
    } finally { CloseHandle(process); }
  }

  public static int CurrentSession() { return Process.GetCurrentProcess().SessionId; }

  /** Session of a process; -1 when it cannot be read. */
  public static int SessionOf(uint pid) { uint s; return ProcessIdToSessionId(pid, out s) ? (int)s : -1; }

  public static bool SamePath(string a, string b) {
    if (a == null || b == null) return false;
    try { return string.Equals(Path.GetFullPath(a), Path.GetFullPath(b), StringComparison.OrdinalIgnoreCase); } catch { return false; }
  }

  /** A process and everything it started, the root first (from one snapshot of all processes). */
  public static List<int> Tree(int root) {
    var parents = new List<KeyValuePair<int, int>>();
    IntPtr snap = CreateToolhelp32Snapshot(2, 0);
    if (snap != new IntPtr(-1)) {
      try {
        var e = new PROCESSENTRY32(); e.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32));
        if (Process32FirstW(snap, ref e)) do { parents.Add(new KeyValuePair<int, int>((int)e.th32ProcessID, (int)e.th32ParentProcessID)); } while (Process32NextW(snap, ref e));
      } finally { CloseHandle(snap); }
    }
    var ids = new List<int> { root };
    for (int i = 0; i < ids.Count; i++) foreach (var pair in parents) if (pair.Value == ids[i] && pair.Key != 0 && !ids.Contains(pair.Key)) ids.Add(pair.Key);
    return ids;
  }

  public static string Own() { return Application.ExecutablePath; }

  [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetTokenInformation(IntPtr token, int infoClass, IntPtr buffer, int length, out int returned);
  [DllImport("advapi32.dll")] static extern IntPtr GetSidSubAuthority(IntPtr sid, uint n);
  [DllImport("advapi32.dll")] static extern IntPtr GetSidSubAuthorityCount(IntPtr sid);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();

  /**
   * This process's integrity level: low, medium, high or system. A program file marked low (a folder made by a
   * low-integrity process) runs low, and Windows then refuses it child sessions, pipes to others and scheduled tasks.
   */
  public static string Integrity() {
    IntPtr token;
    if (!OpenProcessToken(GetCurrentProcess(), 8, out token)) return "unknown";
    try {
      int length;
      GetTokenInformation(token, 25, IntPtr.Zero, 0, out length);
      IntPtr buffer = Marshal.AllocHGlobal(length);
      try {
        if (!GetTokenInformation(token, 25, buffer, length, out length)) return "unknown";
        IntPtr sid = Marshal.ReadIntPtr(buffer);
        int n = Marshal.ReadByte(GetSidSubAuthorityCount(sid));
        int rid = Marshal.ReadInt32(GetSidSubAuthority(sid, (uint)(n - 1)));
        return rid >= 0x4000 ? "system" : rid >= 0x3000 ? "high" : rid >= 0x2000 ? "medium" : "low";
      } finally { Marshal.FreeHGlobal(buffer); }
    } finally { CloseHandle(token); }
  }
}

/** The pipe between the viewer and the agent: its name, who may open it. */
static class BdPipe {
  public static string Name(string sid, int session) { return "MultiGameAssistant.Backdesk." + sid + "." + session + "." + BdProgram.Build; }
  public static SecurityIdentifier User() { using (var id = WindowsIdentity.GetCurrent()) return id.User; }
  /**
   * Owned by the user; network logons (NU) denied everything, the user allowed everything (FA); not inheriting
   * anything from above (P).
   */
  public static PipeSecurity Security(SecurityIdentifier user) {
    var security = new PipeSecurity();
    security.SetSecurityDescriptorSddlForm("O:" + user.Value + "D:P(D;;FA;;;NU)(A;;FA;;;" + user.Value + ")");
    return security;
  }
}

/** Who is at the other end of a pipe: only this same program file, in the session it should be in. */
static class BdPeer {
  /** The other end's process: the client's when this is the server end, else the server's. */
  public static uint Pid(PipeStream pipe, bool serverEnd) {
    uint pid;
    IntPtr handle = pipe.SafePipeHandle.DangerousGetHandle();
    bool known = serverEnd ? BdNative.GetNamedPipeClientProcessId(handle, out pid) : BdNative.GetNamedPipeServerProcessId(handle, out pid);
    if (!known) throw new Win32Exception(Marshal.GetLastWin32Error());
    return pid;
  }

  /** Null when the process is this program in an accepted session; otherwise what is wrong with it, for the log. */
  public static string Refusal(uint pid, Func<int, bool> sessionAccepted) {
    int session = BdNative.SessionOf(pid);
    if (session < 0 || !sessionAccepted(session)) return "process " + pid + " is in session " + session;
    string path = BdNative.ProcessPath(pid);
    if (!BdNative.SamePath(path, BdNative.Own())) return "process " + pid + " is " + (path ?? "an unknown program");
    return null;
  }
}

/** Key names to virtual-key codes, as the desktop helper takes them ("ctrl+a"). */
static class BdKeys {
  static readonly Dictionary<string, ushort> named = new Dictionary<string, ushort> {
    { "ctrl", 0x11 }, { "control", 0x11 }, { "shift", 0x10 }, { "alt", 0x12 }, { "win", 0x5B }, { "enter", 0x0D }, { "return", 0x0D }, { "esc", 0x1B }, { "escape", 0x1B },
    { "tab", 0x09 }, { "backspace", 0x08 }, { "delete", 0x2E }, { "del", 0x2E }, { "space", 0x20 }, { "up", 0x26 }, { "down", 0x28 }, { "left", 0x25 }, { "right", 0x27 },
    { "home", 0x24 }, { "end", 0x23 }, { "pageup", 0x21 }, { "pagedown", 0x22 },
  };
  public static ushort[] Parse(string keys) {
    var list = new List<ushort>();
    foreach (string raw in (keys ?? "").Split('+')) {
      string n = raw.Trim().ToLowerInvariant();
      ushort vk;
      if (named.TryGetValue(n, out vk)) { list.Add(vk); continue; }
      int f;
      if (n.Length >= 2 && n[0] == 'f' && int.TryParse(n.Substring(1), out f) && f >= 1 && f <= 12) { list.Add((ushort)(0x6F + f)); continue; }
      if (n.Length == 1 && ((n[0] >= 'a' && n[0] <= 'z') || (n[0] >= '0' && n[0] <= '9'))) { list.Add((ushort)char.ToUpperInvariant(n[0])); continue; }
      throw new Exception("不认识的按键：" + raw);
    }
    return list.ToArray();
  }
}

/** Programs started in this session: their output and exit go out as events. */
static class BdProcs {
  public static Action<object> Emit = delegate { };

  public static int Spawn(string file, string arguments, string cwd) {
    var info = new ProcessStartInfo(file, arguments ?? "");
    info.UseShellExecute = false; info.RedirectStandardOutput = true; info.RedirectStandardError = true; info.CreateNoWindow = false;
    if (!string.IsNullOrEmpty(cwd)) info.WorkingDirectory = cwd;
    var process = new Process(); process.StartInfo = info; process.EnableRaisingEvents = true;
    process.Start();
    int pid = process.Id;
    var pumps = new CountdownEvent(2);
    Pump(process.StandardOutput.BaseStream, pid, "stdout", pumps);
    Pump(process.StandardError.BaseStream, pid, "stderr", pumps);
    var waiter = new Thread(() => {
      process.WaitForExit();
      // The last output first; a program it started may hold the pipes open, so not forever.
      pumps.Wait(2000);
      int code;
      try { code = process.ExitCode; } catch { code = -1; }
      Emit(new Dictionary<string, object> { { "event", "exit" }, { "pid", pid }, { "code", code } });
      process.Dispose();
    });
    waiter.IsBackground = true; waiter.Start();
    return pid;
  }

  static void Pump(Stream stream, int pid, string name, CountdownEvent done) {
    var thread = new Thread(() => {
      var buffer = new byte[16384];
      try {
        int n;
        while ((n = stream.Read(buffer, 0, buffer.Length)) > 0) Emit(new Dictionary<string, object> { { "event", "out" }, { "pid", pid }, { "stream", name }, { "data", Convert.ToBase64String(buffer, 0, n) } });
      } catch { }
      done.Signal();
    });
    thread.IsBackground = true; thread.Start();
  }

  /** A program on its own (a game): not followed. */
  public static int Start(string file, string arguments, string cwd) {
    var info = new ProcessStartInfo(file, arguments ?? "");
    info.UseShellExecute = true;
    info.WorkingDirectory = string.IsNullOrEmpty(cwd) ? Path.GetDirectoryName(file) : cwd;
    using (var process = Process.Start(info)) return process == null ? 0 : process.Id;
  }

  /** taskkill on a process and everything it started. @returns taskkill's exit code. */
  public static int Kill(int pid, bool force) {
    var info = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "taskkill.exe"), "/PID " + pid + " /T" + (force ? " /F" : ""));
    info.UseShellExecute = false; info.CreateNoWindow = true;
    using (var process = Process.Start(info)) { process.WaitForExit(15000); return process.HasExited ? process.ExitCode : -1; }
  }

  /** This session's processes, by image name (without .exe, any case) when one is given. */
  public static object[] List(string name) {
    int session = BdNative.CurrentSession();
    string wanted = name == null ? null : (name.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) ? name.Substring(0, name.Length - 4) : name);
    var list = new List<object>();
    foreach (var p in Process.GetProcesses()) {
      using (p) {
        try {
          if (p.SessionId != session) continue;
          if (wanted != null && !string.Equals(p.ProcessName, wanted, StringComparison.OrdinalIgnoreCase)) continue;
          list.Add(new Dictionary<string, object> { { "pid", p.Id }, { "name", p.ProcessName } });
        } catch { }
      }
    }
    return list.ToArray();
  }
}

/** The desktop operations (the same as the PowerShell helper's), plus starting programs. */
static class BdOps {
  static Dictionary<string, object> Box(int[] r) { return new Dictionary<string, object> { { "x", r[0] }, { "y", r[1] }, { "width", r[2] }, { "height", r[3] } }; }

  /**
   * A screenshot: saved where asked, or (no path) handed back in the answer as base64 PNG. The app asks for
   * the latter: this session need not see the app's folders (another user's view of AppData, a folder only
   * a packaged app sees, a drive mapped in one session only).
   */
  static object Shot(Dictionary<string, object> req, Func<string, object> take) {
    string path = BdJson.Str(req, "path");
    if (!string.IsNullOrEmpty(path)) return take(path);
    string temp = Path.Combine(Path.GetTempPath(), "adg-backdesk-" + Guid.NewGuid().ToString("N") + ".png");
    try {
      var answer = take(temp) as Dictionary<string, object> ?? new Dictionary<string, object>();
      answer["png"] = Convert.ToBase64String(File.ReadAllBytes(temp));
      return answer;
    } finally {
      try { File.Delete(temp); } catch { }
    }
  }

  public static object Handle(Dictionary<string, object> req) {
    string op = BdJson.Str(req, "op");
    switch (op) {
      case "ping": return "pong";
      case "echo": return BdJson.Str(req, "text");
      case "hello": return Hello();
      case "windows": {
        var list = new List<object>();
        var names = new Dictionary<uint, string>();
        foreach (var w in AdgWin.Windows()) {
          string name;
          if (!names.TryGetValue(w.pid, out name)) {
            try { using (var p = Process.GetProcessById((int)w.pid)) name = p.ProcessName; } catch { name = null; }
            names[w.pid] = name;
          }
          list.Add(new Dictionary<string, object> {
            { "hwnd", w.hwnd }, { "title", w.title }, { "className", w.className }, { "pid", w.pid }, { "x", w.x }, { "y", w.y }, { "width", w.width }, { "height", w.height },
            { "minimized", w.minimized }, { "dialog", w.dialog }, { "topmost", w.topmost }, { "transparent", w.transparent }, { "process", name },
          });
        }
        return list.ToArray();
      }
      case "tree": return BdNative.Tree((int)BdJson.Long(req, "pid", 0)).ToArray();
      case "raise": AdgWin.Raise(BdJson.Longs(req, "hwnds")); return true;
      case "capture": return Shot(req, p => Box(AdgWin.Capture(BdJson.Long(req, "hwnd", 0), p)));
      case "captureRect": return Shot(req, p => { AdgWin.CaptureRect((int)BdJson.Long(req, "x", 0), (int)BdJson.Long(req, "y", 0), (int)BdJson.Long(req, "width", 1), (int)BdJson.Long(req, "height", 1), p); return true; });
      case "monitors": {
        var list = new List<object>();
        foreach (var m in AdgWin.Monitors()) list.Add(new Dictionary<string, object> { { "x", m[0] }, { "y", m[1] }, { "width", m[2] }, { "height", m[3] }, { "primary", m[4] == 1 } });
        return list.ToArray();
      }
      case "rect": { var r = AdgWin.Rect(BdJson.Long(req, "hwnd", 0)); return r == null ? null : Box(r); }
      case "focus": return AdgWin.Focus(BdJson.Long(req, "hwnd", 0));
      case "click": AdgWin.Click((int)BdJson.Long(req, "x", 0), (int)BdJson.Long(req, "y", 0), BdJson.Str(req, "button") ?? "left", BdJson.Bool(req, "double")); return true;
      case "drag": AdgWin.Drag((int)BdJson.Long(req, "x1", 0), (int)BdJson.Long(req, "y1", 0), (int)BdJson.Long(req, "x2", 0), (int)BdJson.Long(req, "y2", 0), (int)BdJson.Long(req, "ms", 400)); return true;
      case "scroll": AdgWin.Scroll((int)BdJson.Long(req, "x", 0), (int)BdJson.Long(req, "y", 0), (int)BdJson.Long(req, "notches", 0)); return true;
      case "keys": AdgWin.Keys(BdKeys.Parse(BdJson.Str(req, "keys"))); return true;
      case "type": AdgWin.Type(BdJson.Str(req, "text") ?? ""); return true;
      case "suspend": {
        int n = 0;
        bool resume = BdJson.Bool(req, "resume");
        foreach (int p in BdNative.Tree((int)BdJson.Long(req, "pid", 0))) if (AdgWin.Suspend((uint)p, resume)) n++;
        return n;
      }
      case "cursor": { var c = AdgWin.CursorPos(); return c == null ? null : new Dictionary<string, object> { { "x", c[0] }, { "y", c[1] } }; }
      case "foreground": return AdgWin.ForegroundWindow();
      case "spawn": return BdProcs.Spawn(BdJson.Str(req, "file"), BdJson.Str(req, "arguments"), BdJson.Str(req, "cwd"));
      case "start": return BdProcs.Start(BdJson.Str(req, "file"), BdJson.Str(req, "arguments"), BdJson.Str(req, "cwd"));
      case "kill": return BdProcs.Kill((int)BdJson.Long(req, "pid", 0), BdJson.Bool(req, "force"));
      case "processes": return BdProcs.List(BdJson.Str(req, "name"));
      case "session": return BdNative.SessionOf((uint)BdJson.Long(req, "pid", 0));
      default: throw new Exception("unknown op " + op);
    }
  }

  public static Dictionary<string, object> Hello() {
    return new Dictionary<string, object> {
      { "build", BdProgram.Build }, { "session", BdNative.CurrentSession() }, { "pid", Process.GetCurrentProcess().Id }, { "exe", BdNative.Own() },
      { "elevated", BdNative.Integrity() == "high" || BdNative.Integrity() == "system" }, { "integrity", BdNative.Integrity() },
    };
  }

  /** Answer one request line on a pool thread: a slow operation does not hold up the others. */
  public static void Answer(BdIO io, string line) {
    Dictionary<string, object> req;
    try { req = BdJson.Parse(line); } catch { return; }
    if (req == null) return;
    object id = req.ContainsKey("id") ? req["id"] : null;
    ThreadPool.QueueUserWorkItem(_ => {
      Dictionary<string, object> reply;
      try { reply = new Dictionary<string, object> { { "id", id }, { "ok", true }, { "result", Handle(req) } }; }
      catch (Exception ex) { reply = new Dictionary<string, object> { { "id", id }, { "ok", false }, { "error", ex.Message } }; }
      io.Write(reply);
    });
  }
}

static class BdAgent {
  static volatile BdIO current;

  /** The operations over stdin/stdout, in this session. */
  public static int RunStdio() {
    AdgWin.InitDpi();
    var io = new BdIO(Console.OpenStandardInput(), Console.OpenStandardOutput());
    BdProcs.Emit = message => io.Write(message);
    io.Write(new Dictionary<string, object> { { "ready", true } });
    string line;
    while ((line = io.Read()) != null) BdOps.Answer(io, line);
    return 0;
  }

  /** The pipe server in the child session. One client (the viewer) at a time. */
  public static int Run() {
    AdgWin.InitDpi();
    int session = BdNative.CurrentSession();
    SecurityIdentifier user = BdPipe.User();
    string name = BdPipe.Name(user.Value, session);
    bool first;
    // A second agent of this build in this session (a launch retried too early) leaves at once.
    using (new Mutex(false, "Local\\" + name + ".agent", out first)) {
      if (!first) { BdLog.Write("agent " + BdProgram.Build + ": another one is already running in session " + session); return 0; }
      BdLog.Write("agent " + BdProgram.Build + " listening in session " + session);
      BdProcs.Emit = message => { var io = current; if (io != null) io.Write(message); };
      PipeSecurity security = BdPipe.Security(user);
      while (true) Serve(name, session, security);
    }
  }

  /** Wait for the viewer (only from a session other than this one) and answer it until it leaves. */
  static void Serve(string name, int session, PipeSecurity security) {
    using (var pipe = new NamedPipeServerStream(name, PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous, 65536, 65536, security)) {
      pipe.WaitForConnection();
      uint viewer = 0;
      try {
        viewer = BdPeer.Pid(pipe, true);
        string refusal = BdPeer.Refusal(viewer, s => s != session);
        if (refusal != null) { BdLog.Write("agent refused a client: " + refusal); return; }
        BdLog.Write("agent: viewer " + viewer + " connected");
        var io = new BdIO(pipe, pipe);
        current = io;
        io.Write(new Dictionary<string, object> { { "event", "hello" }, { "hello", BdOps.Hello() } });
        for (string line = io.Read(); line != null; line = io.Read()) BdOps.Answer(io, line);
        BdLog.Write("agent: viewer " + viewer + " left");
      } catch (Exception ex) {
        BdLog.Write("agent connection " + (viewer == 0 ? "" : "with viewer " + viewer + " ") + "failed: " + ex.Message);
      } finally {
        current = null;
      }
    }
  }
}

// ---- The Remote Desktop ActiveX control (mstscax.dll, part of Windows) ----------------------------------------

/**
 * What the helper needs of the control, looked up in the control's own type library (mstscax.dll) when it is
 * used, so nothing about its layout is written down here: the class to create (MsRdpClient9NotSafeForScripting),
 * the two settings that only exist on interfaces without IDispatch (called through their function table), and
 * the numbers of its events.
 */
static class BdRdpLib {
  [DllImport("oleaut32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
  static extern ComTypes.ITypeLib LoadTypeLibEx(string file, int registerKind);

  [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int PutBool(IntPtr self, short value);
  [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int PutNamed(IntPtr self, [MarshalAs(UnmanagedType.BStr)] string name, IntPtr value);

  static ComTypes.ITypeLib library;

  static ComTypes.ITypeLib Library {
    get {
      // REGKIND_NONE (2): read it, register nothing. In a 32-bit process System32 is SysWOW64's copy.
      if (library == null) library = LoadTypeLibEx(Path.Combine(Environment.SystemDirectory, "mstscax.dll"), 2);
      return library;
    }
  }

  static ComTypes.ITypeInfo Named(string name) {
    ComTypes.ITypeLib lib = Library;
    for (int i = lib.GetTypeInfoCount() - 1; i >= 0; i--) {
      string found, doc, file; int context;
      lib.GetDocumentation(i, out found, out doc, out context, out file);
      if (found != name) continue;
      ComTypes.ITypeInfo info;
      lib.GetTypeInfo(i, out info);
      return info;
    }
    throw new InvalidOperationException("mstscax.dll 里没有 " + name + "（这个版本的 Windows 远程桌面组件太旧）");
  }

  static T Read<T>(ComTypes.ITypeInfo info, Func<ComTypes.TYPEATTR, T> pick) {
    IntPtr attr;
    info.GetTypeAttr(out attr);
    try { return pick((ComTypes.TYPEATTR)Marshal.PtrToStructure(attr, typeof(ComTypes.TYPEATTR))); }
    finally { info.ReleaseTypeAttr(attr); }
  }

  /** The control to create in the window. */
  public static string ControlClass() {
    return Read(Named("MsRdpClient9NotSafeForScripting"), a => a.guid).ToString("D");
  }

  /** Index in the function table of a property's put function, as the type library places it. */
  static int PutSlot(ComTypes.ITypeInfo face, string property) {
    int count = Read(face, a => (int)a.cFuncs);
    for (int i = 0; i < count; i++) {
      IntPtr desc;
      face.GetFuncDesc(i, out desc);
      try {
        var f = (ComTypes.FUNCDESC)Marshal.PtrToStructure(desc, typeof(ComTypes.FUNCDESC));
        if (f.invkind != ComTypes.INVOKEKIND.INVOKE_PROPERTYPUT) continue;
        string found, doc, file; int context;
        face.GetDocumentation(f.memid, out found, out doc, out context, out file);
        if (found == property) return f.oVft / IntPtr.Size;
      } finally { face.ReleaseFuncDesc(desc); }
    }
    throw new InvalidOperationException("mstscax.dll 里找不到 " + property);
  }

  /** Set a property on one of the control's interfaces that scripts cannot reach. */
  static void Put<T>(object control, string interfaceName, string property, Func<T, IntPtr, int> invoke) where T : class {
    ComTypes.ITypeInfo face = Named(interfaceName);
    Guid iid = Read(face, a => a.guid);
    int slot = PutSlot(face, property);
    IntPtr unknown = Marshal.GetIUnknownForObject(control);
    IntPtr pointer = IntPtr.Zero;
    try {
      Marshal.ThrowExceptionForHR(Marshal.QueryInterface(unknown, ref iid, out pointer));
      IntPtr function = Marshal.ReadIntPtr(Marshal.ReadIntPtr(pointer), slot * IntPtr.Size);
      Marshal.ThrowExceptionForHR(invoke((T)(object)Marshal.GetDelegateForFunctionPointer(function, typeof(T)), pointer));
    } finally {
      if (pointer != IntPtr.Zero) Marshal.Release(pointer);
      Marshal.Release(unknown);
    }
  }

  /** IMsRdpClientNonScriptable5.AllowPromptingForCredentials: may Windows ask for the password in the control. */
  public static void AllowPrompting(object control, bool allow) {
    Put<PutBool>(control, "IMsRdpClientNonScriptable5", "AllowPromptingForCredentials", (put, self) => put(self, (short)(allow ? -1 : 0)));
  }

  /** IMsRdpExtendedSettings.Property with a VT_BOOL value (ConnectToChildSession). */
  public static void SetFlag(object control, string name, bool value) {
    IntPtr variant = Marshal.AllocCoTaskMem(32); // a VARIANT is 16 bytes, 24 in a 64-bit process
    try {
      Marshal.GetNativeVariantForObject(value, variant);
      Put<PutNamed>(control, "IMsRdpExtendedSettings", "Property", (put, self) => put(self, name, variant));
    } finally { Marshal.FreeCoTaskMem(variant); }
  }

  /** The control's default event interface (IMsTscAxEvents), as its class declares it. */
  static ComTypes.ITypeInfo Events() {
    ComTypes.ITypeInfo control = Named("MsRdpClient9NotSafeForScripting");
    int count = Read(control, a => (int)a.cImplTypes);
    const ComTypes.IMPLTYPEFLAGS wanted = ComTypes.IMPLTYPEFLAGS.IMPLTYPEFLAG_FSOURCE | ComTypes.IMPLTYPEFLAGS.IMPLTYPEFLAG_FDEFAULT;
    for (int i = 0; i < count; i++) {
      ComTypes.IMPLTYPEFLAGS flags;
      control.GetImplTypeFlags(i, out flags);
      if ((flags & wanted) != wanted) continue;
      int reference;
      control.GetRefTypeOfImplType(i, out reference);
      ComTypes.ITypeInfo events;
      control.GetRefTypeInfo(reference, out events);
      return events;
    }
    throw new InvalidOperationException("mstscax.dll 没有说明远程桌面控件的事件");
  }

  /** Have the control call this when the named event fires (the handler takes the event's arguments). */
  public static void On(object control, string name, Delegate handler) {
    ComTypes.ITypeInfo events = Events();
    var ids = new int[1];
    events.GetIDsOfNames(new[] { name }, 1, ids);
    ComEventsHelper.Combine(control, Read(events, a => a.guid), ids[0], handler);
  }
}

/** The control in the viewer window (AxHost creates it from its class id). */
sealed class BdRdpHost : AxHost {
  public BdRdpHost(string clsid) : base(clsid) { }
  public object Instance { get { return GetOcx(); } }
}

/**
 * Disconnect reasons that mean Windows refused the sign-in: Microsoft's SSL_ERR_* codes, listed for discReason on
 * https://learn.microsoft.com/windows/win32/termserv/imstscaxevents-ondisconnected (the rest are dropped connections).
 */
static class BdSignIn {
  sealed class Refusal {
    public readonly string Text;
    /** A saved password Windows refused for this is deleted: trying it again could lock the account. */
    public readonly bool ForgetPassword;
    public Refusal(string text, bool forgetPassword) { Text = text; ForgetPassword = forgetPassword; }
  }

  static readonly Dictionary<int, Refusal> Refusals = new Dictionary<int, Refusal> {
    { 0x807, new Refusal("Windows 说密码不对", true) },                                              // SSL_ERR_LOGON_FAILURE
    { 0xA07, new Refusal("Windows 不认识这个账户", true) },                                          // SSL_ERR_NO_SUCH_USER
    { 0xB07, new Refusal("这个账户被停用了", false) },                                               // SSL_ERR_ACCOUNT_DISABLED
    { 0xC07, new Refusal("这个账户不能这样登录（没有设密码的账户不能登录远程桌面）", true) },          // SSL_ERR_ACCOUNT_RESTRICTION
    { 0xD07, new Refusal("密码错的次数太多，账户被暂时锁定了", false) },                              // SSL_ERR_ACCOUNT_LOCKED_OUT
    { 0xE07, new Refusal("这个账户已过期", false) },                                                 // SSL_ERR_ACCOUNT_EXPIRED
    { 0xF07, new Refusal("密码过期了，需要先改密码", true) },                                        // SSL_ERR_PASSWORD_EXPIRED
    { 0x1207, new Refusal("Windows 要求先改密码", true) },                                           // SSL_ERR_PASSWORD_MUST_CHANGE
  };

  /** What Windows refused, in words; null when it was not a refused sign-in. */
  public static string Text(int reason) { Refusal r; return Refusals.TryGetValue(reason, out r) ? r.Text : null; }

  public static bool Forget(int reason) { Refusal r; return Refusals.TryGetValue(reason, out r) && r.ForgetPassword; }
}

/** The background desktop's password, in Windows Credential Manager (this user only). */
static class BdCredential {
  const string Target = "MultiGameAssistant/Backdesk";
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct CREDENTIAL {
    public uint Flags; public uint Type; public string TargetName; public string Comment; public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public uint CredentialBlobSize; public IntPtr CredentialBlob; public uint Persist; public uint AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName;
  }
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CredWriteW(ref CREDENTIAL credential, uint flags);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CredReadW(string target, uint type, uint flags, out IntPtr credential);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CredDeleteW(string target, uint type, uint flags);
  [DllImport("advapi32.dll")] static extern void CredFree(IntPtr buffer);

  public static void Save(string user, string password) {
    byte[] blob = Encoding.Unicode.GetBytes(password);
    IntPtr buffer = Marshal.AllocHGlobal(Math.Max(1, blob.Length));
    try {
      Marshal.Copy(blob, 0, buffer, blob.Length);
      var c = new CREDENTIAL { Type = 1, TargetName = Target, Comment = "多游戏助手 · 后台桌面", CredentialBlobSize = (uint)blob.Length, CredentialBlob = buffer, Persist = 2, UserName = user };
      if (!CredWriteW(ref c, 0)) throw new Win32Exception(Marshal.GetLastWin32Error());
    } finally {
      for (int i = 0; i < blob.Length; i++) Marshal.WriteByte(buffer, i, 0);
      Marshal.FreeHGlobal(buffer);
      Array.Clear(blob, 0, blob.Length);
    }
  }

  public static string Read() {
    IntPtr p;
    if (!CredReadW(Target, 1, 0, out p)) return null;
    try {
      var c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
      if (c.CredentialBlobSize == 0) return "";
      return Marshal.PtrToStringUni(c.CredentialBlob, (int)c.CredentialBlobSize / 2);
    } finally { CredFree(p); }
  }

  public static bool Exists() { IntPtr p; if (!CredReadW(Target, 1, 0, out p)) return false; CredFree(p); return true; }
  public static void Delete() { CredDeleteW(Target, 1, 0); }

  public static string Account() { return Environment.MachineName + "\\" + Environment.UserName; }

  /**
   * Whether this account signs in with an empty password: 0 it does (no password, and Windows lets it sign in
   * remotely), 1327 it has none but Windows allows that at the screen only, 1326 it has a password. A refused try
   * can count toward the account's lockout: asked only when the person leaves the password empty.
   */
  public static int Blank() { return Check(""); }

  /**
   * The person said this account has no password (「这个账户没有密码」): checked with Windows, then saved
   * empty. @returns saved-blank, blocked (Windows limits such accounts to the screen), has-password, or error N.
   */
  public static string SaveNone() {
    int blank = Blank();
    BdLog.Write("no password, as the person says: " + (blank == 0 ? "signs in" : "error " + blank));
    if (blank == 1326) return "has-password";
    if (blank == 1327) return "blocked";
    if (blank != 0) return "error " + blank;
    Save(Account(), "");
    return "saved-blank";
  }

  /** Windows' own check of a typed password (a network sign-in), before it is saved. @returns 0, or the Win32 error. */
  public static int Check(string password) {
    IntPtr token;
    if (BdNative.LogonUserW(Environment.UserName, Environment.MachineName, password, 3, 0, out token)) { BdNative.CloseHandlePublic(token); return 0; }
    return Marshal.GetLastWin32Error();
  }
}

/** The person types the password here, in a window of its own: it never goes through the app. */
sealed class BdPasswordForm : Form {
  readonly TextBox box = new TextBox();
  readonly Label error = new Label();
  string refused;
  /** saved, saved-blank (an account without a password), blocked (no password, and Windows refuses that), cancelled. */
  public string Outcome = "cancelled";

  public BdPasswordForm() {
    Text = "多游戏助手 · 后台桌面";
    FormBorderStyle = FormBorderStyle.FixedDialog; MaximizeBox = false; MinimizeBox = false; StartPosition = FormStartPosition.CenterScreen; TopMost = true;
    Font = new Font("Microsoft YaHei UI", 9f); AutoScaleMode = AutoScaleMode.Dpi; AutoScaleDimensions = new SizeF(96, 96);
    ClientSize = new Size(440, 236);
    var title = new Label { Text = "保存后台桌面的登录密码", Left = 20, Top = 16, AutoSize = true, Font = new Font("Microsoft YaHei UI", 11f, FontStyle.Bold) };
    var info = new Label {
      Text = "后台桌面用 Windows 账户「" + BdCredential.Account() + "」登录，要填这个账户的密码（不是 PIN）；账户没有设密码就留空，直接点「保存」。密码先交给 Windows 核对，再存进本机的 Windows 凭据管理器，只有你这个账户能读。",
      Left = 20, Top = 46, Width = 400, Height = 62, UseMnemonic = false,
    };
    box.UseSystemPasswordChar = true; box.Left = 20; box.Top = 112; box.Width = 400;
    error.Left = 20; error.Top = 142; error.Width = 400; error.Height = 44; error.ForeColor = Color.Firebrick; error.UseMnemonic = false;
    var ok = new Button { Text = "保存", Left = 252, Top = 192, Width = 80, Height = 30 };
    var cancel = new Button { Text = "取消", Left = 340, Top = 192, Width = 80, Height = 30, DialogResult = DialogResult.Cancel };
    ok.Click += delegate {
      string text = box.Text;
      if (text.Length == 0) {
        int blank = BdCredential.Blank();
        BdLog.Write("empty password: " + (blank == 0 ? "signs in" : "error " + blank));
        if (blank == 1326) { error.Text = "这个账户有密码：请填上它（不是 PIN）。"; return; }
        if (blank == 1327) { Outcome = "blocked"; error.Text = "这个账户没有密码，Windows 默认不让这样的账户登录后台桌面。关掉这个窗口，在「后台桌面」设置页上选择怎么办。"; return; }
        if (blank != 0) { error.Text = "Windows 没有接受空密码（错误 " + blank + "）。"; return; }
        try { BdCredential.Save(BdCredential.Account(), ""); Outcome = "saved-blank"; DialogResult = DialogResult.OK; }
        catch (Exception ex) { error.Text = "没能存进凭据管理器：" + ex.Message; }
        return;
      }
      if (text != refused) {
        int check = BdCredential.Check(text);
        if (check == 1326) { refused = text; error.Text = "Windows 说这个密码不对。改好再保存；确定没错就再点一次「保存」。"; box.SelectAll(); box.Focus(); return; }
        if (check != 0) BdLog.Write("password check: error " + check + " (saved anyway)");
      }
      try { BdCredential.Save(BdCredential.Account(), text); Outcome = "saved"; DialogResult = DialogResult.OK; }
      catch (Exception ex) { error.Text = "没能存进凭据管理器：" + ex.Message; }
    };
    box.TextChanged += delegate { if (box.Text != refused) error.Text = ""; };
    Controls.AddRange(new Control[] { title, info, box, error, ok, cancel });
    AcceptButton = ok; CancelButton = cancel;
    Shown += delegate { Activate(); box.Focus(); };
  }
}

/** Starts a program in another of this user's sessions: a one-off scheduled task, run there, then deleted. */
static class BdLauncher {
  /** Start a program in a session as this user, through a one-off task. @returns the program's pid when known, else 0. */
  public static uint Run(uint session, string exe, string arguments, string dir) {
    Type type = Type.GetTypeFromProgID("Schedule.Service");
    if (type == null) throw new Exception("这台电脑没有任务计划程序服务");
    dynamic service = Activator.CreateInstance(type);
    service.Connect();
    dynamic folder = service.GetFolder("\\");
    dynamic definition = service.NewTask(0);
    string account;
    using (var identity = WindowsIdentity.GetCurrent()) account = identity.Name;
    definition.RegistrationInfo.Author = "MultiGameAssistant";
    definition.RegistrationInfo.Description = "多游戏助手：在后台桌面（会话 " + session + "）里启动助手，启动后即删除";
    definition.Settings.Enabled = true;
    definition.Settings.Hidden = true;
    definition.Settings.AllowDemandStart = true;
    definition.Settings.DisallowStartIfOnBatteries = false;
    definition.Settings.StopIfGoingOnBatteries = false;
    definition.Settings.ExecutionTimeLimit = "PT0S";
    definition.Settings.MultipleInstances = 0;
    definition.Principal.UserId = account;
    definition.Principal.LogonType = 3;
    definition.Principal.RunLevel = 0;
    dynamic action = definition.Actions.Create(0);
    action.Path = exe;
    action.Arguments = arguments;
    action.WorkingDirectory = dir;
    string name = "MultiGameAssistant-Backdesk-" + Guid.NewGuid().ToString("N");
    dynamic task = folder.RegisterTaskDefinition(name, definition, 6, account, null, 3, null);
    try {
      dynamic running = task.RunEx(null, 4, (int)session, null);
      if (running == null) throw new Exception("任务计划程序没有启动它");
      // The task is deleted once its program runs: deleted before, a start still queued may be dropped.
      var clock = Stopwatch.StartNew();
      uint pid = 0;
      while (clock.ElapsedMilliseconds < 5000) {
        try { running.Refresh(); pid = (uint)running.EnginePID; } catch { break; }
        if (pid != 0) break;
        Thread.Sleep(100);
      }
      return pid;
    } finally {
      try { folder.DeleteTask(name, 0); } catch { }
    }
  }
}

/** The window in the person's session that keeps the child session connected. */
sealed class BdViewerForm : Form {
  public readonly BdRdpHost Rdp = new BdRdpHost(BdRdpLib.ControlClass());
  public bool AllowClose;
  public BdViewerForm() {
    Text = "多游戏助手 · 后台桌面";
    Width = 1000; Height = 620; StartPosition = FormStartPosition.CenterScreen; ShowInTaskbar = true;
    Rdp.Dock = DockStyle.Fill;
    Controls.Add(Rdp);
  }
  protected override void OnFormClosing(FormClosingEventArgs e) {
    // Closing only hides it: the background desktop stays connected (the app signs it out).
    if (!AllowClose && e.CloseReason == CloseReason.UserClosing) { e.Cancel = true; Hide(); BdViewer.Report("window", 0); return; }
    base.OnFormClosing(e);
  }
}

static class BdViewer {
  static BdIO node;
  static BdViewerForm form;
  static dynamic ocx;
  static BdIO agent;
  static NamedPipeClientStream agentPipe;
  static readonly object agentGate = new object();
  static int lastState = -1;
  static bool eventsHooked;
  static bool usedSavedPassword;
  static bool hideAfterLogin;

  public static int Run() {
    Application.EnableVisualStyles();
    node = new BdIO(Console.OpenStandardInput(), Console.OpenStandardOutput());
    form = new BdViewerForm();
    IntPtr handle = form.Handle; // its handle now, so requests can be marshalled to it before it is shown
    var poll = new System.Windows.Forms.Timer { Interval = 500 };
    poll.Tick += delegate { Poll(); };
    poll.Start();
    var reader = new Thread(ReadNode);
    reader.IsBackground = true; reader.Start();
    node.Write(new Dictionary<string, object> { { "ready", true }, { "build", BdProgram.Build }, { "session", BdNative.CurrentSession() } });
    Application.Run();
    return 0;
  }

  public static void Report(string what, int value) {
    node.Write(new Dictionary<string, object> { { "event", "window" }, { "visible", form.Visible } });
  }

  static void Event(Dictionary<string, object> message) { message["event"] = message.ContainsKey("event") ? message["event"] : "rdp"; node.Write(message); }

  static void ReadNode() {
    string line;
    while ((line = node.Read()) != null) {
      Dictionary<string, object> req;
      try { req = BdJson.Parse(line); } catch { continue; }
      if (req == null) continue;
      Dispatch(req);
    }
    // Node went away: leave the background desktop signed in (its programs keep running) but disconnected.
    form.BeginInvoke(new Action(() => { try { if (ocx != null && (int)ocx.Connected != 0) ocx.Disconnect(); } catch { } form.AllowClose = true; Application.Exit(); }));
  }

  static void Reply(object id, object result) { node.Write(new Dictionary<string, object> { { "id", id }, { "ok", true }, { "result", result } }); }
  static void Fail(object id, Exception ex) { node.Write(new Dictionary<string, object> { { "id", id }, { "ok", false }, { "error", ex.Message } }); }

  static void OnUi(object id, Func<object> work) {
    form.BeginInvoke(new Action(() => { try { Reply(id, work()); } catch (Exception ex) { Fail(id, ex); } }));
  }

  static void Dispatch(Dictionary<string, object> req) {
    object id = req.ContainsKey("id") ? req["id"] : null;
    string op = BdJson.Str(req, "op");
    switch (op) {
      case "connect": OnUi(id, () => Connect((int)BdJson.Long(req, "width", 1600), (int)BdJson.Long(req, "height", 900), BdJson.Bool(req, "show"), BdJson.Bool(req, "prompt"))); return;
      case "disconnect": OnUi(id, () => { if (ocx != null && (int)ocx.Connected != 0) ocx.Disconnect(); return true; }); return;
      case "status": OnUi(id, () => Status()); return;
      case "show": OnUi(id, () => { form.Show(); form.WindowState = FormWindowState.Normal; form.Activate(); return true; }); return;
      case "hide": OnUi(id, () => { form.WindowState = FormWindowState.Minimized; form.Hide(); return true; }); return;
      case "password": OnUi(id, () => { using (var dialog = new BdPasswordForm()) { dialog.ShowDialog(); return dialog.Outcome; } }); return;
      case "resize": OnUi(id, () => Resize((int)BdJson.Long(req, "width", 1920), (int)BdJson.Long(req, "height", 1080))); return;
      case "forgetPassword": OnUi(id, () => { BdCredential.Delete(); return true; }); return;
      case "passwordNone": OnUi(id, () => BdCredential.SaveNone()); return;
      case "logoff": OnUi(id, () => Logoff()); return;
      case "lock": OnUi(id, () => BdNative.LockWorkStation()); return;
      case "agent": ThreadPool.QueueUserWorkItem(_ => { try { Reply(id, EnsureAgent(BdJson.Long(req, "timeoutMs", 45000))); } catch (Exception ex) { Fail(id, ex); } }); return;
      case "call": {
        var inner = BdJson.Obj(req, "request");
        BdIO io = agent;
        if (inner == null) { Fail(id, new Exception("call without a request")); return; }
        if (io == null) { Fail(id, new Exception("后台桌面的助手没有连上")); return; }
        inner["id"] = id;
        if (!io.Write(inner)) Fail(id, new Exception("后台桌面的助手断开了"));
        return;
      }
      case "quit": form.BeginInvoke(new Action(() => { form.AllowClose = true; Application.Exit(); })); Reply(id, true); return;
      default: Fail(id, new Exception("unknown op " + op)); return;
    }
  }

  static object Status() {
    uint? child = BdNative.ChildSessionId();
    int connected = 0;
    try { if (ocx != null) connected = (int)ocx.Connected; } catch { }
    return new Dictionary<string, object> {
      { "connected", connected }, { "childSession", child.HasValue ? (object)(long)child.Value : null }, { "visible", form.Visible }, { "agent", agent != null }, { "savedPassword", BdCredential.Exists() },
    };
  }

  /** Ask the signed-in session for another screen size without signing in again (the app checks it took). */
  static object Resize(int width, int height) {
    if (ocx == null || (int)ocx.Connected == 0) return new Dictionary<string, object> { { "resized", false }, { "error", "没有连着" } };
    try {
      ocx.UpdateSessionDisplaySettings((uint)width, (uint)height, (uint)width, (uint)height, (uint)0, (uint)100, (uint)100);
      BdLog.Write("asked the child session for " + width + "x" + height);
      return new Dictionary<string, object> { { "resized", true } };
    } catch (Exception ex) {
      BdLog.Write("resize to " + width + "x" + height + ": " + ex.Message);
      return new Dictionary<string, object> { { "resized", false }, { "error", ex.Message } };
    }
  }

  /** askAnyway: let Windows ask for the password even with one saved (an empty one it would not take). */
  static object Connect(int width, int height, bool show, bool askAnyway) {
    if (ocx != null && (int)ocx.Connected != 0) return Status();
    // The control starts only in a window on the screen. Without a saved password Windows asks for one in it.
    string password = BdCredential.Read();
    bool prompt = password == null || askAnyway;
    hideAfterLogin = !show && !prompt;
    form.Show();
    form.WindowState = show || prompt ? FormWindowState.Normal : FormWindowState.Minimized;
    if (show || prompt) form.Activate();
    if (ocx == null) {
      form.Rdp.CreateControl();
      ocx = form.Rdp.Instance;
    }
    object control = form.Rdp.Instance;
    if (!eventsHooked) {
      try {
        BdRdpLib.On(control, "OnConnecting", new Action(() => OnRdp("connecting", 0)));
        BdRdpLib.On(control, "OnConnected", new Action(() => OnRdp("connected", 0)));
        BdRdpLib.On(control, "OnLoginComplete", new Action(() => OnRdp("login", 0)));
        BdRdpLib.On(control, "OnDisconnected", new Action<int>(reason => OnRdp("disconnected", reason)));
        eventsHooked = true;
      } catch (Exception ex) { BdLog.Write("rdp events: " + ex.Message); }
    }
    ocx.Server = "localhost";
    usedSavedPassword = password != null;
    if (password != null) {
      ocx.UserName = BdCredential.Account();
      ocx.AdvancedSettings2.ClearTextPassword = password;
    }
    // With a saved password (an empty one too: an account without a password) Windows signs in without asking,
    // unless asked to; with none it asks in the control.
    Setting("prompting", () => BdRdpLib.AllowPrompting(control, prompt));
    ocx.DesktopWidth = width;
    ocx.DesktopHeight = height;
    Setting("smart sizing", () => { ocx.AdvancedSettings2.SmartSizing = true; });
    Setting("colour depth", () => { ocx.ColorDepth = 32; });
    Setting("credssp", () => { ocx.AdvancedSettings7.EnableCredSspSupport = true; });
    Setting("clipboard", () => { ocx.AdvancedSettings2.RedirectClipboard = false; });
    // IMsRdpExtendedSettings::Property "ConnectToChildSession": this PC's child session instead of a server.
    BdRdpLib.SetFlag(control, "ConnectToChildSession", true);
    BdLog.Write("connecting to the child session (" + width + "x" + height + ", saved password: " + (password == null ? "no" : password.Length == 0 ? "empty" : "yes") + (askAnyway ? ", Windows asks" : "") + ")");
    ocx.Connect();
    return Status();
  }

  /** A setting the connection works without: a failure is only logged. */
  static void Setting(string what, Action apply) {
    try { apply(); } catch (Exception ex) { BdLog.Write(what + ": " + ex.Message); }
  }

  static void OnRdp(string what, int reason) {
    var message = new Dictionary<string, object> { { "event", "rdp" }, { "state", what } };
    if (what == "disconnected") {
      message["reason"] = reason;
      int extended = 0;
      try { extended = (int)ocx.ExtendedDisconnectReason; } catch { }
      message["extended"] = extended;
      try { message["text"] = (string)ocx.GetErrorDescription((uint)reason, (uint)extended); } catch { }
      string refused = BdSignIn.Text(reason);
      if (refused != null) message["signIn"] = refused;
      if (usedSavedPassword && BdSignIn.Forget(reason)) { BdCredential.Delete(); message["passwordForgotten"] = true; }
      BdLog.Write("disconnected: reason " + reason + ", extended " + extended);
    } else if (what == "login") {
      uint? child = BdNative.ChildSessionId();
      if (child.HasValue) message["childSession"] = (long)child.Value;
      BdLog.Write("signed in to the child session " + (child.HasValue ? child.Value.ToString() : "?"));
      if (hideAfterLogin) { hideAfterLogin = false; form.BeginInvoke(new Action(() => { form.WindowState = FormWindowState.Minimized; form.Hide(); Report("window", 0); })); }
    }
    node.Write(message);
  }

  static void Poll() {
    int state = 0;
    try { if (ocx != null) state = (int)ocx.Connected; } catch { }
    if (state == lastState) return;
    lastState = state;
    node.Write(new Dictionary<string, object> { { "event", "state" }, { "connected", state } });
  }

  static object Logoff() {
    DropAgent();
    try { if (ocx != null && (int)ocx.Connected != 0) ocx.Disconnect(); } catch { }
    uint? child = BdNative.ChildSessionId();
    if (!child.HasValue) return false;
    if (!BdNative.WTSLogoffSession(IntPtr.Zero, child.Value, false)) throw new Win32Exception(Marshal.GetLastWin32Error());
    BdLog.Write("signed out child session " + child.Value);
    return true;
  }

  static void DropAgent() {
    lock (agentGate) {
      if (agentPipe != null) { try { agentPipe.Dispose(); } catch { } }
      agentPipe = null; agent = null;
    }
  }

  /**
   * Connect to the agent in the child session, starting it there first when it does not answer.
   * An agent of another build (the app was updated) is ended: it listens on another pipe.
   */
  static object EnsureAgent(long timeoutMs) {
    uint? first = BdNative.ChildSessionId();
    if (!first.HasValue) throw new Exception("后台桌面还没有登录（没有子会话）");
    lock (agentGate) {
      if (agent != null && agentPipe != null && agentPipe.IsConnected) return new Dictionary<string, object> { { "session", (long)first.Value }, { "started", false } };
    }
    var clock = Stopwatch.StartNew();
    uint child = SettledChild(first.Value, 20000);
    string user = BdPipe.User().Value;
    string name = BdPipe.Name(user, (int)child);
    bool started = false;
    int attempts = 0;
    NamedPipeClientStream pipe = TryOpen(name, 1500);
    if (pipe == null) {
      EndForeignAgents(child);
      started = true;
      while (pipe == null && clock.ElapsedMilliseconds < timeoutMs) {
        attempts++;
        uint pid;
        try {
          pid = BdLauncher.Run(child, BdNative.Own(), "-agent", Path.GetDirectoryName(BdNative.Own()));
        } catch (ArgumentException ex) {
          // The session number changed under us (a sign-in passes through a short-lived session).
          BdLog.Write("the task scheduler refused session " + child + " (" + ex.Message + "; " + BdNative.SessionText(child) + ")");
          Thread.Sleep(1000);
          uint? again = BdNative.ChildSessionId();
          if (!again.HasValue) throw new Exception("后台桌面的登录断开了（没有子会话）");
          child = SettledChild(again.Value, 10000);
          name = BdPipe.Name(user, (int)child);
          continue;
        }
        BdLog.Write("started the agent in session " + child + (pid == 0 ? "" : " (pid " + pid + ")") + (attempts > 1 ? ", attempt " + attempts : ""));
        var wait = Stopwatch.StartNew();
        while (pipe == null && wait.ElapsedMilliseconds < 12000 && clock.ElapsedMilliseconds < timeoutMs) pipe = TryOpen(name, 1000);
        if (pipe == null) BdLog.Write("no answer from the agent " + wait.ElapsedMilliseconds + " ms after starting it (" + BdNative.SessionText(child) + "; agents there: " + AgentsIn(child) + ")");
      }
      if (pipe == null) throw new Exception("后台桌面里的助手 " + (timeoutMs / 1000) + " 秒内没有响应（用任务计划程序启动了 " + attempts + " 次，都没有开始工作）");
    }
    uint server;
    string refusal;
    try { server = BdPeer.Pid(pipe, false); refusal = BdPeer.Refusal(server, s => s == (int)child); }
    catch { pipe.Dispose(); throw; }
    if (refusal != null) {
      pipe.Dispose();
      BdLog.Write("refused the agent pipe: " + refusal);
      throw new Exception("后台桌面里应答的不是本程序的助手，已拒绝连接");
    }
    var io = new BdIO(pipe, pipe);
    lock (agentGate) { agentPipe = pipe; agent = io; }
    var forward = new Thread(() => {
      string line;
      try { while ((line = io.Read()) != null) node.WriteLine(line); } catch { }
      lock (agentGate) { if (agent == io) { agent = null; agentPipe = null; } }
      node.Write(new Dictionary<string, object> { { "event", "agent" }, { "state", "lost" } });
    });
    forward.IsBackground = true; forward.Start();
    BdLog.Write("agent connected in session " + child + (started ? " (started, " + attempts + " attempt" + (attempts == 1 ? "" : "s") + ")" : ""));
    return new Dictionary<string, object> { { "session", (long)child }, { "started", started }, { "ms", clock.ElapsedMilliseconds }, { "server", (long)server }, { "attempts", (long)attempts } };
  }

  /**
   * The child session once it is the person's own and in use: signing in again to a disconnected one passes
   * through a short-lived sign-in session first (another number, no user) before theirs is reconnected.
   */
  static uint SettledChild(uint child, long timeoutMs) {
    var clock = Stopwatch.StartNew();
    uint? last = null;
    for (;;) {
      string user = BdNative.SessionUser(child);
      if (!string.IsNullOrEmpty(user) && BdNative.SessionState(child) == 0 && last.HasValue && last.Value == child) {
        if (clock.ElapsedMilliseconds > 600) BdLog.Write("child session settled as " + child + " after " + clock.ElapsedMilliseconds + " ms");
        return child;
      }
      if (clock.ElapsedMilliseconds > timeoutMs) {
        BdLog.Write("child session not settled after " + timeoutMs + " ms (" + BdNative.SessionText(child) + "), going on");
        return child;
      }
      last = child;
      Thread.Sleep(500);
      uint? now = BdNative.ChildSessionId();
      if (now.HasValue) child = now.Value;
    }
  }

  /** This program's processes in a session, for the log. */
  static string AgentsIn(uint session) {
    var found = new List<string>();
    foreach (var p in Process.GetProcesses()) {
      using (p) {
        try { if (p.SessionId == (int)session && p.ProcessName.StartsWith("AdgBackdesk", StringComparison.OrdinalIgnoreCase)) found.Add(p.Id.ToString(CultureInfo.InvariantCulture)); } catch { }
      }
    }
    return found.Count == 0 ? "none" : string.Join(", ", found);
  }

  static NamedPipeClientStream TryOpen(string name, int timeoutMs) {
    var pipe = new NamedPipeClientStream(".", name, PipeDirection.InOut, PipeOptions.Asynchronous, TokenImpersonationLevel.Identification);
    try { pipe.Connect(timeoutMs); return pipe; } catch { pipe.Dispose(); return null; }
  }

  static void EndForeignAgents(uint session) {
    string own = BdNative.Own();
    foreach (var p in Process.GetProcesses()) {
      using (p) {
        try {
          if (p.SessionId != (int)session || !p.ProcessName.StartsWith("AdgBackdesk", StringComparison.OrdinalIgnoreCase)) continue;
          string path = BdNative.ProcessPath((uint)p.Id);
          BdLog.Write("ending an earlier agent " + p.Id + " (" + path + ")");
          p.Kill();
          if (!p.WaitForExit(5000)) BdLog.Write("agent " + p.Id + " has not ended yet");
        } catch (Exception ex) { BdLog.Write("could not end agent " + p.Id + ": " + ex.Message); }
      }
    }
  }
}

/** One-time Windows settings (as administrator), recorded so they can be put back. */
static class BdSetup {
  const string TsClient = @"HKEY_CURRENT_USER\Software\Microsoft\Terminal Server Client";
  const string TsPolicy = @"HKEY_LOCAL_MACHINE\SOFTWARE\Policies\Microsoft\Windows NT\Terminal Services";
  const string Lsa = @"HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Control\Lsa";

  /**
   * Let accounts without a password sign in remotely, the background desktop included (Windows allows them at
   * the screen only), or put that back. The value found first is recorded so 「还原」 restores it.
   */
  public static int AllowBlank(string stateFile, bool allow) {
    var state = Load(stateFile);
    if (allow) {
      if (!state.ContainsKey("limitBlankPasswordUse")) { state["limitBlankPasswordUse"] = Registry.GetValue(Lsa, "LimitBlankPasswordUse", null); Save(stateFile, state); }
      Registry.SetValue(Lsa, "LimitBlankPasswordUse", 0, RegistryValueKind.DWord);
      BdLog.Write("blank-password sign-in allowed");
    } else {
      // Recorded: as found (absent means Windows' default, limited); not recorded: limited.
      Put(Lsa, "LimitBlankPasswordUse", state.ContainsKey("limitBlankPasswordUse") ? state["limitBlankPasswordUse"] : 1);
      if (state.Remove("limitBlankPasswordUse")) { if (state.Count == 0) File.Delete(stateFile); else Save(stateFile, state); }
      BdLog.Write("blank-password sign-in limited again");
    }
    return 0;
  }

  public static int Apply(string stateFile) {
    var state = Load(stateFile);
    bool enabled;
    BdNative.WTSIsChildSessionsEnabled(out enabled);
    if (!state.ContainsKey("childSessions")) state["childSessions"] = enabled;
    if (!state.ContainsKey("suppressWhenMinimized")) state["suppressWhenMinimized"] = Registry.GetValue(TsClient, "RemoteDesktop_SuppressWhenMinimized", null);
    if (!state.ContainsKey("hardwareGraphics")) state["hardwareGraphics"] = Registry.GetValue(TsPolicy, "bEnumerateHWBeforeSW", null);
    state["appliedAt"] = DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture);
    Save(stateFile, state);
    if (!BdNative.WTSEnableChildSessions(true)) { BdLog.Write("setup: WTSEnableChildSessions failed " + Marshal.GetLastWin32Error()); return 3; }
    // The child session keeps drawing while its window is minimized (scripts look at it).
    Registry.SetValue(TsClient, "RemoteDesktop_SuppressWhenMinimized", 2, RegistryValueKind.DWord);
    // Remote sessions on the graphics card, not the CPU (Windows 10 renders them in software otherwise).
    Registry.SetValue(TsPolicy, "bEnumerateHWBeforeSW", 1, RegistryValueKind.DWord);
    BdLog.Write("setup done");
    return 0;
  }

  public static int Restore(string stateFile) {
    var state = Load(stateFile);
    if (state.Count == 0) return 0;
    if (state.ContainsKey("childSessions") && !(state["childSessions"] is bool && (bool)state["childSessions"])) BdNative.WTSEnableChildSessions(false);
    // Only what this app changed (and recorded): a value it found absent is deleted again.
    if (state.ContainsKey("suppressWhenMinimized")) Put(TsClient, "RemoteDesktop_SuppressWhenMinimized", state["suppressWhenMinimized"]);
    if (state.ContainsKey("hardwareGraphics")) Put(TsPolicy, "bEnumerateHWBeforeSW", state["hardwareGraphics"]);
    if (state.ContainsKey("limitBlankPasswordUse")) Put(Lsa, "LimitBlankPasswordUse", state["limitBlankPasswordUse"]);
    File.Delete(stateFile);
    BdLog.Write("setup undone");
    return 0;
  }

  static void Put(string key, string name, object value) {
    if (value == null) {
      string path = key.Substring(key.IndexOf('\\') + 1);
      RegistryKey root = key.StartsWith("HKEY_CURRENT_USER") ? Registry.CurrentUser : Registry.LocalMachine;
      using (var k = root.OpenSubKey(path, true)) if (k != null) k.DeleteValue(name, false);
    } else {
      Registry.SetValue(key, name, Convert.ToInt32(value, CultureInfo.InvariantCulture), RegistryValueKind.DWord);
    }
  }

  static Dictionary<string, object> Load(string file) {
    try { if (File.Exists(file)) { var d = BdJson.Parse(File.ReadAllText(file, Encoding.UTF8)); if (d != null) return d; } } catch { }
    return new Dictionary<string, object>();
  }
  static void Save(string file, Dictionary<string, object> state) {
    Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(file)));
    File.WriteAllText(file, BdJson.Write(state), new UTF8Encoding(false));
  }
}

/** What decides whether the background desktop can work here (read only). */
static class BdCheck {
  static object Reg(string key, string name) { try { return Registry.GetValue(key, name, null); } catch { return null; } }

  public static Dictionary<string, object> Collect() {
    var d = new Dictionary<string, object>();
    const string cv = @"HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Windows NT\CurrentVersion";
    string edition = Convert.ToString(Reg(cv, "EditionID")) ?? "";
    string product = Convert.ToString(Reg(cv, "ProductName")) ?? "";
    d["edition"] = edition;
    d["product"] = product;
    d["build"] = Convert.ToString(Reg(cv, "CurrentBuild")) + "." + Convert.ToString(Reg(cv, "UBR"));
    d["version"] = Convert.ToString(Reg(cv, "DisplayVersion")) ?? Convert.ToString(Reg(cv, "ReleaseId"));
    d["home"] = edition.StartsWith("Core", StringComparison.OrdinalIgnoreCase) || product.IndexOf(" Home", StringComparison.OrdinalIgnoreCase) >= 0;
    d["session"] = BdNative.CurrentSession();
    d["remoteSession"] = BdNative.GetSystemMetrics(0x1000) != 0;
    string integrity = BdNative.Integrity();
    d["integrity"] = integrity;
    d["elevated"] = integrity == "high" || integrity == "system";
    d["account"] = BdCredential.Account();
    bool enabled = false, api = true;
    try { BdNative.WTSIsChildSessionsEnabled(out enabled); } catch (EntryPointNotFoundException) { api = false; }
    d["childSessionsApi"] = api;
    d["childSessionsEnabled"] = enabled;
    uint? child = api ? BdNative.ChildSessionId() : null;
    d["childSession"] = child.HasValue ? (object)(long)child.Value : null;
    const string ts = @"HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Control\Terminal Server";
    const string policy = @"HKEY_LOCAL_MACHINE\SOFTWARE\Policies\Microsoft\Windows NT\Terminal Services";
    d["denyConnections"] = Reg(ts, "fDenyTSConnections");
    d["denyConnectionsPolicy"] = Reg(policy, "fDenyTSConnections");
    d["hardwareGraphics"] = Reg(policy, "bEnumerateHWBeforeSW");
    d["suppressWhenMinimized"] = Reg(@"HKEY_CURRENT_USER\Software\Microsoft\Terminal Server Client", "RemoteDesktop_SuppressWhenMinimized");
    d["limitBlankPasswordUse"] = Reg(@"HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Control\Lsa", "LimitBlankPasswordUse");
    d["passwordLess"] = Reg(@"HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Windows NT\CurrentVersion\PasswordLess\Device", "DevicePasswordLessBuildVersion");
    string dll = Convert.ToString(Reg(@"HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Services\TermService\Parameters", "ServiceDll"));
    d["serviceDll"] = dll;
    string native = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "termsrv.dll");
    d["termsrvNative"] = dll != null && BdNative.SamePath(Environment.ExpandEnvironmentVariables(dll), native);
    try { using (var service = new ServiceController("TermService")) d["termService"] = service.Status.ToString(); } catch (Exception ex) { d["termService"] = "unknown: " + ex.Message; }
    var adapters = new List<object>();
    try { using (var searcher = new ManagementObjectSearcher("SELECT Name FROM Win32_VideoController")) foreach (ManagementObject o in searcher.Get()) using (o) adapters.Add(Convert.ToString(o["Name"])); } catch { }
    d["adapters"] = adapters.ToArray();
    d["savedPassword"] = BdCredential.Exists();
    d["build_id"] = BdProgram.Build;
    return d;
  }
}
`
