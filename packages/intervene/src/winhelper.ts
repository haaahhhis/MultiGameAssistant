/**
 * The Windows executor: one long-lived PowerShell process with a small C#
 * class (Win32 calls only), driven by JSON lines on stdin and stdout. No
 * native Node module to build or ship.
 *
 * The class is compiled once with the .NET Framework's own csc.exe, started
 * directly, into a DLL cached by its source hash; PowerShell then only loads
 * it. Compiling with `Add-Type -TypeDefinition` (CodeDom starting csc.exe on
 * every start) fails on some machines with a Win32Exception, so that is only
 * the fallback.
 *
 * Coordinates are physical screen pixels (the process is per-monitor DPI
 * aware), the same as the screenshots it takes.
 *
 * The same class serves the background desktop's helper (@adg/backdesk),
 * which answers the same operations from inside the child session: both are
 * driven through `WinOps`.
 */
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

/** The Win32 calls (windows, screenshots, input, pausing), as C# 5 for the .NET Framework's csc.exe. */
export const WIN_CSHARP = String.raw`
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text;

public static class AdgWin {
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  delegate bool EnumProc(IntPtr hwnd, IntPtr param);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc callback, IntPtr param);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr hwnd, StringBuilder text, int max);
  [DllImport("user32.dll")] static extern int GetWindowTextLengthW(IntPtr hwnd);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hwnd, int attribute, out RECT rect, int size);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hwnd, int attribute, out int value, int size);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr hwnd, StringBuilder name, int max);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr hwnd, uint command);
  [DllImport("user32.dll")] static extern int GetWindowLongW(IntPtr hwnd, int index);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] static extern IntPtr SendMessageTimeoutW(IntPtr hwnd, uint message, IntPtr wparam, IntPtr lparam, uint flags, uint timeout, out IntPtr result);
  [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr hwnd, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hwnd);
  [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr hwnd, int command);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit)] public struct InputUnion { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public InputUnion u; }
  [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint count, INPUT[] inputs, int size);
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("ntdll.dll")] static extern int NtSuspendProcess(IntPtr handle);
  [DllImport("ntdll.dll")] static extern int NtResumeProcess(IntPtr handle);

  public static void InitDpi() {
    try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; } catch {}
    try { SetProcessDPIAware(); } catch {}
  }

  /** dialog: a standard dialog box (message boxes are) or a window owned by another; transparent: clicks pass through it (overlays). */
  public class Win { public long hwnd; public string title; public string className; public uint pid; public int x, y, width, height; public bool minimized, dialog, topmost, transparent; }

  static RECT Bounds(IntPtr hwnd) {
    RECT r;
    if (DwmGetWindowAttribute(hwnd, 9, out r, Marshal.SizeOf(typeof(RECT))) != 0) GetWindowRect(hwnd, out r);
    return r;
  }

  /** Visible titled top-level windows, topmost first (z-order). Cloaked ones (apps on another virtual desktop, suspended store apps) are not on the screen. */
  public static Win[] Windows() {
    var list = new List<Win>();
    EnumWindows((h, p) => {
      if (!IsWindowVisible(h)) return true;
      int n = GetWindowTextLengthW(h);
      if (n == 0) return true;
      int cloaked;
      if (DwmGetWindowAttribute(h, 14, out cloaked, 4) == 0 && cloaked != 0) return true;
      var sb = new StringBuilder(n + 1);
      GetWindowTextW(h, sb, sb.Capacity);
      var cls = new StringBuilder(256);
      GetClassNameW(h, cls, cls.Capacity);
      uint pid; GetWindowThreadProcessId(h, out pid);
      var r = Bounds(h);
      int ex = GetWindowLongW(h, -20);
      list.Add(new Win {
        hwnd = h.ToInt64(), title = sb.ToString(), className = cls.ToString(), pid = pid, x = r.Left, y = r.Top, width = r.Right - r.Left, height = r.Bottom - r.Top, minimized = IsIconic(h),
        dialog = cls.ToString() == "#32770" || GetWindow(h, 4) != IntPtr.Zero, topmost = (ex & 0x8) != 0, transparent = (ex & 0x20) != 0,
      });
      return true;
    }, IntPtr.Zero);
    return list.ToArray();
  }

  /** Whether the window's thread answers within half a second: not when its process is suspended or hung. */
  static bool Responds(IntPtr hwnd) {
    IntPtr result;
    return SendMessageTimeoutW(hwnd, 0, IntPtr.Zero, IntPtr.Zero, 0x2, 500, out result) != IntPtr.Zero;
  }

  const uint RAISE = 0x0001 | 0x0002 | 0x0010 | 0x4000; // no size, no move, no activate, async
  /**
   * Bring windows above the other (non-topmost) windows without taking the
   * focus, listed topmost first; minimized ones are restored. Async: a window
   * whose thread is suspended or hung does not block the helper.
   */
  public static void Raise(long[] hwnds) {
    for (int i = hwnds.Length - 1; i >= 0; i--) {
      var handle = new IntPtr(hwnds[i]);
      if (IsIconic(handle)) ShowWindowAsync(handle, 4);
      SetWindowPos(handle, new IntPtr(-1), 0, 0, 0, 0, RAISE);
      SetWindowPos(handle, new IntPtr(-2), 0, 0, 0, 0, RAISE);
    }
    System.Threading.Thread.Sleep(400);
  }

  /**
   * Show the desktop as Win+D does: every window minimized but those in keep (and the windows they own).
   * A window owned by a visible one goes with its owner; the desktop, the taskbar and overlays stay.
   * @returns the titles of the windows minimized.
   */
  public static string[] MinimizeAll(long[] keep) {
    var kept = new HashSet<long>(keep);
    var done = new List<string>();
    foreach (var w in Windows()) {
      if (w.minimized || w.transparent || kept.Contains(w.hwnd)) continue;
      if (w.className == "Progman" || w.className == "WorkerW" || w.className == "Shell_TrayWnd" || w.className == "Shell_SecondaryTrayWnd") continue;
      var handle = new IntPtr(w.hwnd);
      var owner = GetWindow(handle, 4);
      if (owner != IntPtr.Zero && IsWindowVisible(owner)) continue;
      ShowWindowAsync(handle, 6);
      done.Add(w.title);
    }
    if (done.Count > 0) System.Threading.Thread.Sleep(400);
    return done.ToArray();
  }

  /** Whole virtual screen, or one window (PrintWindow works for windows behind others). Returns x, y, width, height. */
  public static int[] Capture(long hwnd, string path) {
    Bitmap bmp;
    int x, y;
    if (hwnd == 0) {
      x = GetSystemMetrics(76); y = GetSystemMetrics(77);
      int w = GetSystemMetrics(78), h = GetSystemMetrics(79);
      bmp = new Bitmap(w, h, PixelFormat.Format32bppArgb);
      using (var g = Graphics.FromImage(bmp)) g.CopyFromScreen(x, y, 0, 0, bmp.Size);
    } else {
      var handle = new IntPtr(hwnd);
      // PrintWindow waits for the window to paint itself: never for one whose script is paused.
      bool responds = Responds(handle);
      if (IsIconic(handle)) { ShowWindowAsync(handle, 9); System.Threading.Thread.Sleep(300); }
      if (!responds) Raise(new long[] { hwnd });
      // The visible frame (what is on the screen, and where clicks are mapped from) lies inside the window
      // rectangle, which has invisible resize borders (7 px on Windows 10 and 11). PrintWindow draws the whole
      // rectangle from its corner: drawn as it is into a frame-sized picture, everything sat 7 px off.
      var r = Bounds(handle);
      RECT full;
      if (!GetWindowRect(handle, out full)) full = r;
      x = r.Left; y = r.Top;
      int width = Math.Max(1, r.Right - r.Left), height = Math.Max(1, r.Bottom - r.Top);
      bool ok = false;
      bmp = null;
      if (responds) {
        using (var whole = new Bitmap(Math.Max(1, full.Right - full.Left), Math.Max(1, full.Bottom - full.Top), PixelFormat.Format32bppArgb)) {
          using (var g = Graphics.FromImage(whole)) {
            IntPtr hdc = g.GetHdc();
            ok = PrintWindow(handle, hdc, 2);
            g.ReleaseHdc(hdc);
          }
          if (ok) {
            var crop = Rectangle.Intersect(new Rectangle(r.Left - full.Left, r.Top - full.Top, width, height), new Rectangle(0, 0, whole.Width, whole.Height));
            if (crop.Width > 0 && crop.Height > 0) { bmp = whole.Clone(crop, PixelFormat.Format32bppArgb); x = full.Left + crop.X; y = full.Top + crop.Y; }
            else ok = false;
          }
        }
      }
      if (!ok) {
        bmp = new Bitmap(width, height, PixelFormat.Format32bppArgb);
        using (var g = Graphics.FromImage(bmp)) g.CopyFromScreen(x, y, 0, 0, bmp.Size);
      }
    }
    bmp.Save(path, ImageFormat.Png);
    int[] result = new int[] { x, y, bmp.Width, bmp.Height };
    bmp.Dispose();
    return result;
  }

  /** What is on the screen in a rectangle (one monitor, say), in physical pixels. */
  public static void CaptureRect(int x, int y, int width, int height, string path) {
    using (var bmp = new Bitmap(Math.Max(1, width), Math.Max(1, height), PixelFormat.Format32bppArgb)) {
      using (var g = Graphics.FromImage(bmp)) g.CopyFromScreen(x, y, 0, 0, bmp.Size);
      bmp.Save(path, ImageFormat.Png);
    }
  }

  [StructLayout(LayoutKind.Sequential)] struct MONITORINFO { public int cbSize; public RECT rcMonitor; public RECT rcWork; public uint dwFlags; }
  delegate bool MonitorProc(IntPtr monitor, IntPtr hdc, ref RECT rect, IntPtr param);
  [DllImport("user32.dll")] static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr clip, MonitorProc callback, IntPtr param);
  [DllImport("user32.dll")] static extern bool GetMonitorInfoW(IntPtr monitor, ref MONITORINFO info);

  /** The monitors, each x, y, width, height and 1 when it is the primary one (physical pixels). */
  public static int[][] Monitors() {
    var list = new List<int[]>();
    EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, (IntPtr m, IntPtr dc, ref RECT rect, IntPtr p) => {
      var info = new MONITORINFO();
      info.cbSize = Marshal.SizeOf(typeof(MONITORINFO));
      bool primary = GetMonitorInfoW(m, ref info) && (info.dwFlags & 1) != 0;
      list.Add(new int[] { rect.Left, rect.Top, rect.Right - rect.Left, rect.Bottom - rect.Top, primary ? 1 : 0 });
      return true;
    }, IntPtr.Zero);
    return list.ToArray();
  }

  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr hwnd);

  /** Where a window's visible frame is now (x, y, width, height); null when it is gone or minimized. */
  public static int[] Rect(long hwnd) {
    var handle = new IntPtr(hwnd);
    if (!IsWindow(handle) || IsIconic(handle)) return null;
    var r = Bounds(handle);
    return new int[] { r.Left, r.Top, r.Right - r.Left, r.Bottom - r.Top };
  }

  /**
   * Bring a window to the front and give it the keyboard. Windows refuses the
   * focus to a background process; a tap of Alt first lifts that.
   * @returns whether it has the focus now.
   */
  public static bool Focus(long hwnd) {
    var handle = new IntPtr(hwnd);
    Raise(new long[] { hwnd });
    if (!SetForegroundWindow(handle) || GetForegroundWindow() != handle) {
      try { Send(Key(0x12, 0, 0), Key(0x12, 0, 2)); } catch {}
      SetForegroundWindow(handle);
      System.Threading.Thread.Sleep(100);
    }
    return GetForegroundWindow() == handle;
  }

  static INPUT Mouse(uint flags, uint data) { var i = new INPUT { type = 0 }; i.u.mi.dwFlags = flags; i.u.mi.mouseData = data; return i; }
  static INPUT Key(ushort vk, ushort scan, uint flags) { var i = new INPUT { type = 1 }; i.u.ki.wVk = vk; i.u.ki.wScan = scan; i.u.ki.dwFlags = flags; return i; }
  static void Send(params INPUT[] inputs) {
    if (SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT))) != inputs.Length) throw new Exception("SendInput 被拒绝（可能是桌面被锁定，或目标窗口以管理员身份运行而本程序不是）");
  }

  /** How long a button or a key is held: a game that looks at them once a frame misses one let go at once. */
  const int HOLD = 50;

  public static void Click(int x, int y, string button, bool twice) {
    SetCursorPos(x, y);
    uint down = button == "right" ? 0x0008u : 0x0002u, up = button == "right" ? 0x0010u : 0x0004u;
    for (int i = 0; i < (twice ? 2 : 1); i++) {
      if (i > 0) System.Threading.Thread.Sleep(60);
      Send(Mouse(down, 0));
      System.Threading.Thread.Sleep(HOLD);
      Send(Mouse(up, 0));
    }
  }

  public static void Drag(int x1, int y1, int x2, int y2, int ms) {
    SetCursorPos(x1, y1);
    Send(Mouse(0x0002, 0));
    int steps = Math.Max(5, ms / 15);
    for (int i = 1; i <= steps; i++) { SetCursorPos(x1 + (x2 - x1) * i / steps, y1 + (y2 - y1) * i / steps); System.Threading.Thread.Sleep(Math.Max(1, ms / steps)); }
    Send(Mouse(0x0004, 0));
  }

  public static void Scroll(int x, int y, int notches) {
    SetCursorPos(x, y);
    Send(Mouse(0x0800, (uint)(notches * 120)));
  }

  public static void Keys(ushort[] vks) {
    var down = new List<INPUT>();
    var up = new List<INPUT>();
    foreach (var vk in vks) { down.Add(Key(vk, 0, 0)); up.Insert(0, Key(vk, 0, 2)); }
    Send(down.ToArray());
    System.Threading.Thread.Sleep(HOLD);
    Send(up.ToArray());
  }

  public static void Type(string text) {
    var inputs = new List<INPUT>();
    foreach (char c in text) { inputs.Add(Key(0, c, 4)); inputs.Add(Key(0, c, 6)); }
    if (inputs.Count > 0) Send(inputs.ToArray());
  }

  public static bool Suspend(uint pid, bool resume) {
    IntPtr h = OpenProcess(0x0800, false, pid);
    if (h == IntPtr.Zero) return false;
    try { return (resume ? NtResumeProcess(h) : NtSuspendProcess(h)) == 0; } finally { CloseHandle(h); }
  }

  [StructLayout(LayoutKind.Sequential)] struct POINT { public int X, Y; }
  [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT point);

  /** Where the mouse pointer is (physical pixels); null when the desktop cannot be read (locked). */
  public static int[] CursorPos() {
    POINT p;
    if (!GetCursorPos(out p)) return null;
    return new int[] { p.X, p.Y };
  }

  /** The window that has the keyboard (0 when none). */
  public static long ForegroundWindow() { return GetForegroundWindow().ToInt64(); }

  // Input given to one window as messages: the pointer, the keyboard and the window in front stay the person's.
  // Programs that read the pointer or the keys themselves (many 3D games, WPF) do not notice it.
  [DllImport("user32.dll", SetLastError = true)] static extern bool PostMessageW(IntPtr hwnd, uint message, IntPtr wparam, IntPtr lparam);
  [DllImport("user32.dll")] static extern IntPtr ChildWindowFromPointEx(IntPtr parent, POINT point, uint flags);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT point);
  [DllImport("user32.dll")] static extern bool ScreenToClient(IntPtr hwnd, ref POINT point);
  [DllImport("user32.dll")] static extern bool IsChild(IntPtr parent, IntPtr hwnd);
  [DllImport("user32.dll")] static extern uint GetClassLongW(IntPtr hwnd, int index);
  [StructLayout(LayoutKind.Sequential)] struct GUITHREADINFO { public int cbSize; public uint flags; public IntPtr active, focus, capture, menuOwner, moveSize, caret; public RECT caretRect; }
  [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint thread, ref GUITHREADINFO info);
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint thread, uint to, bool attach);
  [DllImport("user32.dll")] static extern IntPtr SetFocus(IntPtr hwnd);
  [StructLayout(LayoutKind.Sequential)] struct MSG { public IntPtr hwnd; public uint message; public IntPtr wparam, lparam; public uint time; public POINT point; public uint extra; }
  [DllImport("user32.dll")] static extern bool PeekMessageW(out MSG message, IntPtr hwnd, uint first, uint last, uint remove);

  /** Share a thread's input state. Windows refuses while this thread has no message queue, which looking for a message gives it. */
  static bool Share(uint thread) {
    MSG none;
    PeekMessageW(out none, IntPtr.Zero, 0, 0, 0);
    return AttachThreadInput(GetCurrentThreadId(), thread, true);
  }
  static void Unshare(uint thread) { AttachThreadInput(GetCurrentThreadId(), thread, false); }
  [DllImport("user32.dll")] static extern bool GetKeyboardState(byte[] state);
  [DllImport("user32.dll")] static extern bool SetKeyboardState(byte[] state);
  [DllImport("user32.dll")] static extern uint MapVirtualKeyW(uint code, uint type);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();

  static void Post(IntPtr hwnd, uint message, long wparam, long lparam) {
    if (PostMessageW(hwnd, message, new IntPtr(wparam), new IntPtr(lparam))) return;
    throw new Exception(Marshal.GetLastWin32Error() == 5 ? "目标窗口以管理员身份运行而本程序不是，不能操作它" : "窗口已经关掉了，先重新截图");
  }

  static long At(IntPtr hwnd, int x, int y) {
    var p = new POINT { X = x, Y = y };
    ScreenToClient(hwnd, ref p);
    return ((p.Y & 0xFFFF) << 16) | (p.X & 0xFFFF);
  }

  /** The control of a window at a point of the screen, whatever covers the window there. */
  static IntPtr Under(IntPtr hwnd, int x, int y) {
    if (!IsWindow(hwnd)) throw new Exception("窗口已经关掉了，先重新截图");
    while (true) {
      var p = new POINT { X = x, Y = y };
      ScreenToClient(hwnd, ref p);
      var child = ChildWindowFromPointEx(hwnd, p, 7); // not the invisible, disabled or transparent ones
      if (child == IntPtr.Zero) throw new Exception("这个位置在窗口的标题栏或边框上，后台操作点不到；要点它就设 real_input=true");
      if (child == hwnd) return hwnd;
      hwnd = child;
    }
  }

  /**
   * A program may bring itself to the front when it is given input (one just started is let to by Windows):
   * the window that was in front gets its place, and the keyboard, back.
   */
  static void KeepFront(IntPtr front, long hwnd) {
    var target = new IntPtr(hwnd);
    if (front == IntPtr.Zero || front == target) return;
    // Windows changes the front only once the window that had it has noticed: a few tenths of a second.
    for (int i = 0; i < 20; i++) {
      if (GetForegroundWindow() == target) {
        uint pid;
        uint thread = GetWindowThreadProcessId(target, out pid);
        // Only the program in front may hand the front over: share its input state for that.
        bool shared = Responds(target) && Share(thread);
        try { SetForegroundWindow(front); } finally { if (shared) Unshare(thread); }
        return;
      }
      System.Threading.Thread.Sleep(25);
    }
  }

  public static void PostClick(long hwnd, int x, int y, string button, bool twice) {
    var front = GetForegroundWindow();
    PostClickOnly(hwnd, x, y, button, twice);
    // A menu a right click opened closes when its window leaves the front.
    if (button != "right") KeepFront(front, hwnd);
  }

  static void PostClickOnly(long hwnd, int x, int y, string button, bool twice) {
    var to = Under(new IntPtr(hwnd), x, y);
    long at = At(to, x, y);
    bool right = button == "right";
    // A .NET Forms button takes the mouse only where it is the window seen on the screen: behind another, tell it it is clicked.
    var cls = new StringBuilder(256);
    GetClassNameW(to, cls, cls.Capacity);
    if (!right && cls.ToString().StartsWith("WindowsForms10.BUTTON") && WindowFromPoint(new POINT { X = x, Y = y }) != to) {
      // It takes that only once something in its window has the focus, which a mouse click gives it first.
      uint pid;
      uint thread = GetWindowThreadProcessId(to, out pid);
      if (Responds(to) && Share(thread)) {
        // In a window never active before, the first time only makes the window active.
        for (int i = 0; i < 3; i++) { SetFocus(to); if (FocusIn(to, thread) == to) break; System.Threading.Thread.Sleep(30); }
        Unshare(thread);
      }
      for (int i = 0; i < (twice ? 2 : 1); i++) Post(to, 0x00F5, 0, 0);
      return;
    }
    uint down = right ? 0x0204u : 0x0201u, up = right ? 0x0205u : 0x0202u;
    int held = right ? 2 : 1;
    Post(to, 0x0200, 0, at);
    Post(to, down, held, at);
    System.Threading.Thread.Sleep(HOLD);
    Post(to, up, 0, at);
    if (!twice) return;
    System.Threading.Thread.Sleep(60);
    Post(to, (GetClassLongW(to, -26) & 8) != 0 ? down + 2 : down, held, at); // CS_DBLCLKS: told of a double click
    System.Threading.Thread.Sleep(HOLD);
    Post(to, up, 0, at);
  }

  public static void PostDrag(long hwnd, int x1, int y1, int x2, int y2, int ms) {
    var front = GetForegroundWindow();
    var to = Under(new IntPtr(hwnd), x1, y1);
    Post(to, 0x0200, 0, At(to, x1, y1));
    Post(to, 0x0201, 1, At(to, x1, y1));
    int steps = Math.Max(5, ms / 15);
    for (int i = 1; i <= steps; i++) { Post(to, 0x0200, 1, At(to, x1 + (x2 - x1) * i / steps, y1 + (y2 - y1) * i / steps)); System.Threading.Thread.Sleep(Math.Max(1, ms / steps)); }
    Post(to, 0x0202, 0, At(to, x2, y2));
    KeepFront(front, hwnd);
  }

  public static void PostScroll(long hwnd, int x, int y, int notches) {
    var to = Under(new IntPtr(hwnd), x, y);
    long at = ((y & 0xFFFF) << 16) | (x & 0xFFFF); // the wheel's message has the screen's coordinates
    for (int i = 0; i < Math.Abs(notches); i++) { Post(to, 0x020A, (long)(Math.Sign(notches) * 120) << 16, at); System.Threading.Thread.Sleep(15); }
  }

  static IntPtr FocusIn(IntPtr hwnd, uint thread) {
    var info = new GUITHREADINFO();
    info.cbSize = Marshal.SizeOf(typeof(GUITHREADINFO));
    if (!GetGUIThreadInfo(thread, ref info) || info.focus == IntPtr.Zero) return IntPtr.Zero;
    return info.focus == hwnd || IsChild(hwnd, info.focus) ? info.focus : IntPtr.Zero;
  }

  /**
   * Run work with this thread sharing the window's input state, and the control that has (or, left to the
   * window, gets) the focus among the window's own. The person's window stays in front.
   */
  static void WithFocus(long hwnd, Action<IntPtr> work) {
    var top = new IntPtr(hwnd);
    var front = GetForegroundWindow();
    uint pid;
    uint thread = GetWindowThreadProcessId(top, out pid);
    if (thread == 0) throw new Exception("窗口已经关掉了，先重新截图");
    // Sharing the input state of a thread that is stopped would stop this one.
    if (!Responds(top)) throw new Exception("窗口没有响应（程序卡住了，或被暂停），现在不能按键或输入");
    if (!Share(thread)) throw new Exception("这个窗口不接受后台的按键和输入；设 real_input=true 再试");
    try {
      var to = FocusIn(top, thread);
      if (to == IntPtr.Zero) { SetFocus(top); to = FocusIn(top, thread); }
      work(to == IntPtr.Zero ? top : to);
    } finally { Unshare(thread); }
    KeepFront(front, hwnd);
  }

  public static void PostKeys(long hwnd, ushort[] vks) {
    WithFocus(hwnd, to => {
      var before = new byte[256];
      GetKeyboardState(before);
      var state = (byte[])before.Clone();
      bool alt = false;
      try {
        for (int i = 0; i < vks.Length * 2; i++) {
          bool down = i < vks.Length;
          ushort vk = vks[down ? i : vks.Length * 2 - 1 - i];
          state[vk] = (byte)(down ? 0x80 : 0);
          SetKeyboardState(state);
          uint scan = MapVirtualKeyW(vk, 0);
          bool extended = (vk >= 0x21 && vk <= 0x2E) || vk == 0x5B;
          long lparam = 1 | ((long)scan << 16) | (extended ? 1L << 24 : 0) | (alt || vk == 0x12 ? 1L << 29 : 0) | (down ? 0 : 3L << 30);
          bool system = alt || vk == 0x12;
          Post(to, (system ? 0x0104u : 0x0100u) + (down ? 0u : 1u), vk, lparam);
          if (vk == 0x12) alt = down;
          System.Threading.Thread.Sleep(HOLD); // a message does not carry the held keys: they are read when it is handled
        }
      } finally { SetKeyboardState(before); }
    });
  }

  public static void PostType(long hwnd, string text) {
    WithFocus(hwnd, to => {
      foreach (char c in text.Replace("\r\n", "\n")) { Post(to, 0x0102, c == '\n' ? '\r' : c, 1); System.Threading.Thread.Sleep(5); }
    });
  }
}
`

const SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
if ($env:ADG_WIN_DLL) { [void][System.Reflection.Assembly]::Load([System.IO.File]::ReadAllBytes($env:ADG_WIN_DLL)) } else { Add-Type -TypeDefinition $env:ADG_WIN_CS -ReferencedAssemblies System.Drawing }
[AdgWin]::InitDpi()
$VK = @{ ctrl = 0x11; control = 0x11; shift = 0x10; alt = 0x12; win = 0x5B; enter = 0x0D; return = 0x0D; esc = 0x1B; escape = 0x1B; tab = 0x09; backspace = 0x08; delete = 0x2E; del = 0x2E; space = 0x20; up = 0x26; down = 0x28; left = 0x25; right = 0x27; home = 0x24; end = 0x23; pageup = 0x21; pagedown = 0x22 }
function Get-Vk([string]$name) {
  $n = $name.Trim().ToLower()
  if ($VK.ContainsKey($n)) { return [uint16]$VK[$n] }
  if ($n -match '^f([1-9]|1[0-2])$') { return [uint16](0x6F + [int]$Matches[1]) }
  if ($n.Length -eq 1 -and $n -match '[a-z0-9]') { return [uint16][char]$n.ToUpper() }
  throw "不认识的按键：$name"
}
function Get-Tree([int]$root) {
  $all = @(Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId)
  $ids = New-Object System.Collections.Generic.List[int]
  $ids.Add($root)
  for ($i = 0; $i -lt $ids.Count; $i++) { foreach ($p in $all) { if ($p.ParentProcessId -eq $ids[$i] -and -not $ids.Contains([int]$p.ProcessId)) { $ids.Add([int]$p.ProcessId) } } }
  return $ids
}
[Console]::Out.WriteLine('{"ready":true}'); [Console]::Out.Flush()
while ($null -ne ($line = [Console]::In.ReadLine())) {
  $id = $null
  try {
    $req = $line | ConvertFrom-Json
    $id = $req.id
    $result = switch ($req.op) {
      'ping' { 'pong' }
      'echo' { $req.text }
      'windows' { @([AdgWin]::Windows() | ForEach-Object { @{ hwnd = $_.hwnd; title = $_.title; className = $_.className; pid = $_.pid; x = $_.x; y = $_.y; width = $_.width; height = $_.height; minimized = $_.minimized; dialog = $_.dialog; topmost = $_.topmost; transparent = $_.transparent; process = (Get-Process -Id $_.pid -ErrorAction SilentlyContinue).ProcessName } }) }
      'tree' { @(Get-Tree ([int]$req.pid)) }
      'raise' { [AdgWin]::Raise([long[]]@($req.hwnds)); $true }
      'minimizeAll' { ,[string[]]@([AdgWin]::MinimizeAll([long[]]@($req.keep | Where-Object { $null -ne $_ }))) }
      'capture' { $r = [AdgWin]::Capture([long]$req.hwnd, [string]$req.path); @{ x = $r[0]; y = $r[1]; width = $r[2]; height = $r[3] } }
      'captureRect' { [AdgWin]::CaptureRect([int]$req.x, [int]$req.y, [int]$req.width, [int]$req.height, [string]$req.path); $true }
      'monitors' { @([AdgWin]::Monitors() | ForEach-Object { @{ x = $_[0]; y = $_[1]; width = $_[2]; height = $_[3]; primary = ($_[4] -eq 1) } }) }
      'rect' { $r = [AdgWin]::Rect([long]$req.hwnd); if ($null -eq $r) { $null } else { @{ x = $r[0]; y = $r[1]; width = $r[2]; height = $r[3] } } }
      'focus' { [AdgWin]::Focus([long]$req.hwnd) }
      'click' { [AdgWin]::Click([int]$req.x, [int]$req.y, [string]$req.button, [bool]$req.double); $true }
      'drag' { [AdgWin]::Drag([int]$req.x1, [int]$req.y1, [int]$req.x2, [int]$req.y2, [int]$req.ms); $true }
      'scroll' { [AdgWin]::Scroll([int]$req.x, [int]$req.y, [int]$req.notches); $true }
      'keys' { [AdgWin]::Keys([uint16[]]@(([string]$req.keys).Split('+') | ForEach-Object { Get-Vk $_ })); $true }
      'type' { [AdgWin]::Type([string]$req.text); $true }
      'postClick' { [AdgWin]::PostClick([long]$req.hwnd, [int]$req.x, [int]$req.y, [string]$req.button, [bool]$req.double); $true }
      'postDrag' { [AdgWin]::PostDrag([long]$req.hwnd, [int]$req.x1, [int]$req.y1, [int]$req.x2, [int]$req.y2, [int]$req.ms); $true }
      'postScroll' { [AdgWin]::PostScroll([long]$req.hwnd, [int]$req.x, [int]$req.y, [int]$req.notches); $true }
      'postKeys' { [AdgWin]::PostKeys([long]$req.hwnd, [uint16[]]@(([string]$req.keys).Split('+') | ForEach-Object { Get-Vk $_ })); $true }
      'postType' { [AdgWin]::PostType([long]$req.hwnd, [string]$req.text); $true }
      'suspend' { $n = 0; foreach ($p in (Get-Tree ([int]$req.pid))) { if ([AdgWin]::Suspend([uint32]$p, [bool]$req.resume)) { $n++ } }; $n }
      'cursor' { $c = [AdgWin]::CursorPos(); if ($null -eq $c) { $null } else { @{ x = $c[0]; y = $c[1] } } }
      'foreground' { [AdgWin]::ForegroundWindow() }
      default { throw "unknown op $($req.op)" }
    }
    [Console]::Out.WriteLine((@{ id = $id; ok = $true; result = $result } | ConvertTo-Json -Compress -Depth 6))
  } catch {
    [Console]::Out.WriteLine((@{ id = $id; ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress -Depth 6))
  }
  [Console]::Out.Flush()
}
`

export interface WinWindow {
  readonly hwnd: number
  readonly title: string
  readonly pid: number
  readonly process?: string
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly minimized: boolean
  readonly className?: string
  /** A standard dialog box (message boxes are) or a window owned by another. */
  readonly dialog?: boolean
  readonly topmost?: boolean
  /** Clicks pass through it (an overlay): it hides nothing that matters. */
  readonly transparent?: boolean
}

/** A monitor, in physical pixels. */
export interface WinMonitor {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly primary: boolean
}

/**
 * The desktop operations, whoever answers them: the PowerShell helper here
 * (`WinHelper`), or the background desktop's helper inside its child session
 * (@adg/backdesk). Only `call` differs.
 */
export abstract class WinOps {
  #dir: string | undefined
  #seq = 0

  /** One operation (`windows`, `capture`, `click`, …) with its arguments. */
  abstract call<T = unknown>(op: string, args?: Record<string, unknown>, timeoutMs?: number): Promise<T>

  windows(): Promise<WinWindow[]> {
    return this.call<WinWindow[] | WinWindow | null>('windows').then(r => (r === null ? [] : Array.isArray(r) ? r : [r]))
  }

  /** A process and all its descendants. */
  tree(pid: number): Promise<number[]> {
    return this.call<number[] | number | null>('tree', { pid }).then(r => (r === null ? [] : Array.isArray(r) ? r : [r]))
  }

  /** Bring windows (topmost first) above the others without taking the focus; minimized ones are restored. */
  async raise(hwnds: readonly number[]): Promise<void> {
    if (hwnds.length > 0) await this.call('raise', { hwnds })
  }

  /** Show the desktop as Win+D does: every window minimized but `keep`. @returns the titles of the windows minimized. */
  minimizeAll(keep: readonly number[] = []): Promise<string[]> {
    // An empty list may come back as null or {} (PowerShell unrolls it).
    return this.call<unknown>('minimizeAll', { keep }).then(r => (Array.isArray(r) ? r.filter((t): t is string => typeof t === 'string') : typeof r === 'string' ? [r] : []))
  }

  /** @returns whether the window has the keyboard focus now. */
  focus(hwnd: number): Promise<boolean> {
    return this.call<boolean>('focus', { hwnd })
  }

  /** The monitors, in physical pixels (a screen left of the primary one starts at a negative x). */
  monitors(): Promise<WinMonitor[]> {
    return this.call<WinMonitor[] | WinMonitor | null>('monitors').then(r => (r === null ? [] : Array.isArray(r) ? r : [r]))
  }

  /** Where a window's visible frame is now; undefined when it is gone or minimized. */
  rect(hwnd: number): Promise<{ x: number; y: number; width: number; height: number } | undefined> {
    return this.call<{ x: number; y: number; width: number; height: number } | null>('rect', { hwnd }).then(r => r ?? undefined)
  }

  /** Where the mouse pointer is; undefined when the desktop cannot be read (locked). */
  cursor(): Promise<{ x: number; y: number } | undefined> {
    return this.call<{ x: number; y: number } | null>('cursor').then(r => r ?? undefined)
  }

  /** A PNG of what is on the screen in a rectangle (one monitor). */
  async captureRect(rect: { x: number; y: number; width: number; height: number }): Promise<Buffer> {
    const path = await this.#shotPath()
    try {
      await this.call('captureRect', { ...rect, path })
      return await readFile(path)
    } catch (error) {
      throw new Error(explain(error))
    } finally {
      await rm(path, { force: true }).catch(() => {})
    }
  }

  /** A PNG of the desktop (hwnd 0) or one window, with where it is on the screen. */
  async capture(hwnd = 0): Promise<{ png: Buffer; x: number; y: number; width: number; height: number }> {
    const path = await this.#shotPath()
    try {
      const at = await this.call<{ x: number; y: number; width: number; height: number }>('capture', { hwnd, path })
      return { png: await readFile(path), ...at }
    } catch (error) {
      throw new Error(explain(error))
    } finally {
      await rm(path, { force: true }).catch(() => {})
    }
  }

  /** Remove the screenshots' temporary folder. */
  protected disposeTemp(): void {
    if (this.#dir !== undefined) void rm(this.#dir, { recursive: true, force: true }).catch(() => {})
    this.#dir = undefined
  }

  /** A temporary folder of this helper's own. */
  protected async tempDir(): Promise<string> {
    this.#dir ??= await mkdtemp(join(tmpdir(), 'adg-win-'))
    return this.#dir
  }

  async #shotPath(): Promise<string> {
    return join(await this.tempDir(), `shot-${Date.now()}-${++this.#seq}.png`)
  }
}

/** One PowerShell helper, started on first use and kept for the life of the plugin. */
export class WinHelper extends WinOps {
  /** Where the compiled DLL is kept (the plugin's data folder); a temp folder when absent. */
  readonly #cacheDir: string | undefined
  #child: ChildProcessWithoutNullStreams | undefined
  #ready: Promise<void> | undefined
  #seq = 0
  readonly #pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()

  constructor(options: { cacheDir?: string } = {}) {
    super()
    this.#cacheDir = options.cacheDir
  }

  async call<T = unknown>(op: string, args: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<T> {
    await this.#start()
    const id = ++this.#seq
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => { this.#pending.delete(id); reject(new Error(`桌面操作超时（${op}）`)) }, timeoutMs)
      this.#pending.set(id, { resolve: v => { clearTimeout(timer); resolve(v as T) }, reject: e => { clearTimeout(timer); reject(e) } })
      this.#child!.stdin.write(`${JSON.stringify({ id, op, ...args })}\n`)
    })
  }

  dispose(): void {
    this.#child?.kill()
    this.#child = undefined
    this.#ready = undefined
    for (const p of this.#pending.values()) p.reject(new Error('桌面助手已退出'))
    this.#pending.clear()
    this.disposeTemp()
  }

  #start(): Promise<void> {
    if (process.platform !== 'win32') return Promise.reject(new Error('桌面操作目前只支持 Windows'))
    this.#ready ??= (async () => {
      let compileError: string | undefined
      const file = join(await this.tempDir(), 'helper.ps1')
      await writeFile(file, `﻿${SCRIPT}`, 'utf8')
      // A compiler problem is not fatal yet: Add-Type gets its chance, and its error is reported.
      const dll = await compileCSharp({ sources: [WIN_CSHARP], target: 'library', references: ['System.Drawing.dll'], dir: this.#cacheDir ?? join(tmpdir(), 'adg-win-cache'), name: 'AdgWin' })
        .catch(error => { compileError = error instanceof Error ? error.message : String(error); return undefined })
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], {
        windowsHide: true, env: { ...process.env, ...(dll === undefined ? { ADG_WIN_CS: WIN_CSHARP } : { ADG_WIN_DLL: dll }) }, stdio: ['pipe', 'pipe', 'pipe'],
      })
      this.#child = child
      let stderr = ''
      child.stderr.on('data', chunk => { stderr = (stderr + String(chunk)).slice(-2000) })
      await new Promise<void>((resolve, reject) => {
        const lines = createInterface({ input: child.stdout })
        const timer = setTimeout(() => reject(new Error('桌面助手启动超时')), 60_000)
        lines.on('line', line => {
          let message: { ready?: boolean; id?: number; ok?: boolean; result?: unknown; error?: string }
          try { message = JSON.parse(line) } catch { return }
          if (message.ready === true) { clearTimeout(timer); resolve(); return }
          const pending = message.id === undefined ? undefined : this.#pending.get(message.id)
          if (pending === undefined) return
          this.#pending.delete(message.id!)
          if (message.ok === true) pending.resolve(message.result)
          else pending.reject(new Error(message.error ?? '桌面操作失败'))
        })
        child.once('exit', code => {
          clearTimeout(timer)
          reject(new Error(`桌面助手没能启动（退出码 ${code}）：${errorLines(stderr)}${compileError === undefined ? '' : `；之前${compileError}`}`))
          this.#child = undefined
          this.#ready = undefined
          for (const p of this.#pending.values()) p.reject(new Error('桌面助手退出了'))
          this.#pending.clear()
        })
      })
    })()
    return this.#ready
  }
}

/**
 * C# sources compiled once with the .NET Framework's csc.exe into `dir`,
 * named by a hash of everything that goes in (a new version builds a new
 * file; one already built is only reused).
 * @returns the DLL or EXE. @throws Error with csc's output when it cannot be built.
 */
export async function compileCSharp(options: {
  readonly sources: readonly string[]
  readonly target: 'library' | 'winexe' | 'exe'
  /** Framework assemblies, e.g. System.Drawing.dll. */
  readonly references: readonly string[]
  readonly dir: string
  /** The file's name before the hash, e.g. `AdgWin`. */
  readonly name: string
}): Promise<string> {
  const hash = sourceHash(options)
  const extension = options.target === 'library' ? 'dll' : 'exe'
  const out = join(options.dir, `${options.name}-${hash}.${extension}`)
  if (existsSync(out)) return out
  await mkdir(options.dir, { recursive: true })
  const sources = options.sources.map((_, i) => join(options.dir, `${options.name}-${hash}.${process.pid}.${i}.cs`))
  const temp = join(options.dir, `${options.name}-${hash}.${process.pid}.tmp`)
  try {
    await Promise.all(options.sources.map((source, i) => writeFile(sources[i]!, source, 'utf8')))
    await new Promise<void>((resolve, reject) => {
      const args = ['/nologo', `/target:${options.target}`, '/optimize+', '/utf8output', `/out:${temp}`, ...options.references.map(r => `/r:${r}`), ...sources]
      execFile(cscPath(), args, { windowsHide: true, timeout: 120_000 }, (error, stdout, stderr) => {
        if (error === null) resolve()
        else reject(new Error(`编译桌面助手失败：${`${stdout}\n${stderr}`.trim() || error.message}`))
      })
    })
    // Another process may have finished the same file first.
    await rename(temp, out).catch(error => { if (!existsSync(out)) throw error })
  } finally {
    for (const source of sources) await rm(source, { force: true }).catch(() => {})
    await rm(temp, { force: true }).catch(() => {})
  }
  return out
}

/** The first 12 hex digits of a hash of what a compiled file is made from. */
export function sourceHash(options: { readonly sources: readonly string[]; readonly target: string; readonly references: readonly string[] }): string {
  const hash = createHash('sha256')
  for (const part of [options.target, ...options.references, ...options.sources]) hash.update(part).update('\0')
  return hash.digest('hex').slice(0, 12)
}

/** The .NET Framework 4 C# compiler that every Windows 10/11 has. */
export function cscPath(): string {
  const root = process.env['SystemRoot'] ?? process.env['windir'] ?? 'C:\\Windows'
  const x64 = join(root, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
  return existsSync(x64) ? x64 : join(root, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe')
}

/** PowerShell's error output without its position and category lines: what actually went wrong. */
export function errorLines(stderr: string): string {
  const lines = stderr.split(/\r?\n/).map(l => l.trim())
    .filter(l => l !== '' && !/^(\+|所在位置|At line|At [A-Z]:|CategoryInfo|FullyQualifiedErrorId|~+$)/.test(l))
  return lines.slice(0, 3).join(' ').slice(0, 400) || stderr.trim().split(/\r?\n/).pop() || '没有输出'
}

function explain(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  return /handle is invalid|句柄无效/i.test(text) ? '没有可截图的桌面（屏幕锁定、远程桌面已断开或没有显示器）' : text
}
