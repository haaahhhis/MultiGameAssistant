/**
 * The live control's native helper: one C# program (C# 5 for the .NET
 * Framework's csc.exe, compiled on the user's PC like the desktop helper, with
 * its AdgWin class for the mouse and window calls). A process of its own, so
 * recording at ten frames a second never holds up the screen tools' helper.
 * JSON lines on stdin and stdout; when stdin closes it lets go of every key
 * and exits, so nothing stays pressed if the host dies.
 *
 * - Recording: a thread copies the window (from the screen while it is in
 *   front, else PrintWindow) into a ring of small frames, and keeps the newest
 *   one large as well: some models place things badly in a small picture.
 * - `look`: the last moments as an MP4 (H.264 by Media Foundation, part of
 *   Windows: no ffmpeg to ship) and the last frame of it as a JPEG, small or
 *   large. Places are in the small one's pixels either way.
 * - `track`: whether what was at a place of an earlier frame is still there,
 *   else where it went, frame by frame.
 * - Keys go as scan codes: games reading DirectInput or raw input ignore
 *   virtual keys.
 * - Taking over: another window coming to the front, or, once something was
 *   sent, the person moving the mouse refuses every further input.
 */

/** Framework assemblies the helper needs. */
export const LIVE_REFERENCES = ['System.Drawing.dll', 'System.Web.Extensions.dll'] as const

export const LIVE_CSHARP = String.raw`
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

public static class AdgLive {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int a, out RECT r, int s);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint f);
  [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr h);
  [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr h, IntPtr dc);
  [DllImport("gdi32.dll")] static extern bool StretchBlt(IntPtr d, int x, int y, int w, int h, IntPtr s, int sx, int sy, int sw, int sh, uint rop);
  [DllImport("gdi32.dll")] static extern int SetStretchBltMode(IntPtr dc, int mode);
  [DllImport("gdi32.dll")] static extern bool SetBrushOrgEx(IntPtr dc, int x, int y, IntPtr old);
  [DllImport("winmm.dll")] static extern uint timeBeginPeriod(uint ms);
  [DllImport("winmm.dll")] static extern uint timeEndPeriod(uint ms);

  sealed class Frame { public long At; public byte[] Px; }
  static readonly object gate = new object();
  static readonly List<Frame> ring = new List<Frame>();
  static Thread thread;
  static volatile bool running;
  static volatile string fault;
  static int W, H, Stride, Edge;
  /** The newest frame, large. */
  static int BigW, BigH, BigEdge; static byte[] big; static long bigAt = -1;
  static RECT area;
  static IntPtr window;
  static uint owner;
  static double costMs;
  static readonly Stopwatch clock = Stopwatch.StartNew();

  static RECT Bounds(IntPtr h) { RECT r; if (DwmGetWindowAttribute(h, 9, out r, 16) != 0) GetWindowRect(h, out r); return r; }

  static void Size(RECT a) {
    int aw = a.Right - a.Left, ah = a.Bottom - a.Top;
    double k = Math.Min(1.0, (double)Edge / Math.Max(1, Math.Max(aw, ah)));
    area = a;
    W = Math.Max(48, (int)Math.Round(aw * k / 2) * 2); H = Math.Max(48, (int)Math.Round(ah * k / 2) * 2); Stride = W * 4;
    k = Math.Min(1.0, (double)BigEdge / Math.Max(1, Math.Max(aw, ah)));
    BigW = Math.Max(48, (int)Math.Round(aw * k)); BigH = Math.Max(48, (int)Math.Round(ah * k)); big = null; bigAt = -1;
  }

  public static object Start(long hwnd, int fps, int maxEdge, int bigEdge, int seconds, bool minimized) {
    Stop();
    var handle = new IntPtr(hwnd);
    if (!IsWindow(handle)) throw new Exception("窗口已经关掉了");
    if (!minimized && IsIconic(handle)) throw new Exception("窗口最小化了");
    window = handle; Edge = maxEdge; BigEdge = Math.Max(maxEdge, bigEdge);
    GetWindowThreadProcessId(handle, out owner);
    Size(Bounds(handle));
    lock (gate) ring.Clear();
    fault = null; taken = null; armed = false; sent = false; expected = null; running = true;
    thread = new Thread(() => Loop(fps, seconds)); thread.IsBackground = true; thread.Priority = ThreadPriority.AboveNormal; thread.Start();
    return State();
  }

  public static void Stop() {
    running = false;
    var t = thread; thread = null;
    if (t != null) t.Join(2000);
    Release();
    lock (gate) { ring.Clear(); big = null; bigAt = -1; }
  }

  static void Loop(int fps, int seconds) {
    timeBeginPeriod(1);
    Bitmap small = null, large = null, whole = null; byte[] spare = null;
    try {
      double step = 1000.0 / fps, next = clock.Elapsed.TotalMilliseconds;
      while (running) {
        double t0 = clock.Elapsed.TotalMilliseconds;
        if (!IsWindow(window)) { fault = "窗口已经关掉了"; break; }
        Watch();
        if (IsIconic(window)) { Thread.Sleep(50); continue; }
        var a = Bounds(window);
        int aw = a.Right - a.Left, ah = a.Bottom - a.Top;
        if (aw < 48 || ah < 48) { Thread.Sleep(50); continue; }
        // Another size (a game going to its own resolution): the frames so far no longer match.
        if (small == null || Math.Abs(aw - (area.Right - area.Left)) > 2 || Math.Abs(ah - (area.Bottom - area.Top)) > 2) {
          lock (gate) { ring.Clear(); Size(a); }
          if (small != null) { small.Dispose(); large.Dispose(); }
          small = new Bitmap(W, H, PixelFormat.Format32bppRgb); large = new Bitmap(BigW, BigH, PixelFormat.Format32bppRgb); spare = null;
        }
        lock (gate) area = a;
        using (var g = Graphics.FromImage(large)) {
          IntPtr d = g.GetHdc();
          SetStretchBltMode(d, 4); SetBrushOrgEx(d, 0, 0, IntPtr.Zero);
          if (GetForegroundWindow() == window) {
            IntPtr s = GetDC(IntPtr.Zero);
            StretchBlt(d, 0, 0, BigW, BigH, s, a.Left, a.Top, aw, ah, 0x00CC0020);
            ReleaseDC(IntPtr.Zero, s);
          } else {
            RECT full; GetWindowRect(window, out full);
            int fw = Math.Max(1, full.Right - full.Left), fh = Math.Max(1, full.Bottom - full.Top);
            if (whole == null || whole.Width != fw || whole.Height != fh) { if (whole != null) whole.Dispose(); whole = new Bitmap(fw, fh, PixelFormat.Format32bppRgb); }
            using (var gw = Graphics.FromImage(whole)) {
              IntPtr s = gw.GetHdc();
              PrintWindow(window, s, 2);
              StretchBlt(d, 0, 0, BigW, BigH, s, a.Left - full.Left, a.Top - full.Top, aw, ah, 0x00CC0020);
              gw.ReleaseHdc(s);
            }
          }
          using (var gs = Graphics.FromImage(small)) {
            IntPtr t = gs.GetHdc();
            SetStretchBltMode(t, 4); SetBrushOrgEx(t, 0, 0, IntPtr.Zero);
            StretchBlt(t, 0, 0, W, H, d, 0, 0, BigW, BigH, 0x00CC0020);
            gs.ReleaseHdc(t);
          }
          g.ReleaseHdc(d);
        }
        spare = Add(small, large, spare, (long)t0, seconds);
        costMs = costMs * 0.9 + (clock.Elapsed.TotalMilliseconds - t0) * 0.1;
        next += step;
        double wait = next - clock.Elapsed.TotalMilliseconds;
        if (wait < -200) next = clock.Elapsed.TotalMilliseconds; else if (wait > 1) Thread.Sleep((int)wait);
      }
    } catch (Exception ex) { fault = ex.Message; }
    finally { timeEndPeriod(1); if (small != null) { small.Dispose(); large.Dispose(); } if (whole != null) whole.Dispose(); }
  }

  static byte[] Pixels(Bitmap bmp, byte[] px) {
    var data = bmp.LockBits(new Rectangle(0, 0, bmp.Width, bmp.Height), ImageLockMode.ReadOnly, PixelFormat.Format32bppRgb);
    if (px == null) px = new byte[data.Stride * bmp.Height];
    Marshal.Copy(data.Scan0, px, 0, px.Length);
    bmp.UnlockBits(data);
    return px;
  }

  /** @returns the large picture before this one, to be written over by the next: at ten a second new ones would keep the collector busy. */
  static byte[] Add(Bitmap bmp, Bitmap large, byte[] spare, long at, int seconds) {
    byte[] px = Pixels(bmp, null), full = Pixels(large, spare);
    lock (gate) {
      ring.Add(new Frame { At = at, Px = px }); while (ring.Count > 1 && at - ring[0].At > seconds * 1000) ring.RemoveAt(0);
      var old = big; big = full; bigAt = at; return old;
    }
  }

  static Frame[] Last(int ms) {
    lock (gate) {
      if (fault != null) throw new Exception(fault);
      if (ring.Count == 0) throw new Exception("还没有画面");
      long end = ring[ring.Count - 1].At;
      var list = new List<Frame>();
      foreach (var f in ring) if (end - f.At <= ms) list.Add(f);
      return list.ToArray();
    }
  }

  public static Dictionary<string, object> State() {
    lock (gate) return new Dictionary<string, object> {
      { "now", (long)clock.Elapsed.TotalMilliseconds }, { "frames", ring.Count }, { "costMs", Math.Round(costMs, 1) }, { "fault", fault }, { "taken", taken },
      { "x", area.Left }, { "y", area.Top }, { "width", area.Right - area.Left }, { "height", area.Bottom - area.Top }, { "pictureWidth", W }, { "pictureHeight", H },
    };
  }

  /** With a label: written at the top in the middle, so that a model shown many pictures can say which one it means. Not in a corner: games have their back and close buttons there. */
  static string Jpeg(byte[] px, int quality, string label = null, int w = 0, int h = 0) {
    if (w == 0) { w = W; h = H; }
    using (var bmp = new Bitmap(w, h, PixelFormat.Format32bppRgb)) {
      var data = bmp.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.WriteOnly, PixelFormat.Format32bppRgb);
      Marshal.Copy(px, 0, data.Scan0, px.Length); bmp.UnlockBits(data);
      if (label != null) using (var g = Graphics.FromImage(bmp)) using (var font = new Font("Arial", 15, FontStyle.Bold, GraphicsUnit.Pixel)) {
        var size = g.MeasureString(label, font);
        float left = (w - size.Width - 4) / 2;
        g.FillRectangle(Brushes.Black, left, 0, size.Width + 4, size.Height + 2); g.DrawString(label, font, Brushes.White, left + 2, 1);
      }
      ImageCodecInfo codec = null;
      foreach (var c in ImageCodecInfo.GetImageEncoders()) if (c.MimeType == "image/jpeg") codec = c;
      using (var p = new EncoderParameters(1)) using (var ms = new MemoryStream()) {
        p.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)quality);
        bmp.Save(ms, codec, p);
        return Convert.ToBase64String(ms.ToArray());
      }
    }
  }

  /** The last ms of frames as an MP4 played at one frame a second for a model that samples so (slow = fps; bitrate 0: no MP4) or as some JPEGs spread evenly over them, and the last of them as a JPEG, large if asked. */
  public static Dictionary<string, object> Look(int ms, int fps, double slow, int bitrate, int earlier, int quality, string label, bool sharp) {
    Frame[] frames; byte[] full = null; int w = 0, h = 0;
    lock (gate) { frames = Last(ms); if (sharp && big != null && bigAt == frames[frames.Length - 1].At) { full = (byte[])big.Clone(); w = BigW; h = BigH; } }
    var look = Pack(frames, fps, slow, bitrate, earlier, quality, label);
    if (full != null) look["still"] = Jpeg(full, quality, label, w, h);
    return look;
  }

  static Dictionary<string, object> Pack(Frame[] frames, int fps, double slow, int bitrate, int earlier, int quality = 85, string label = null) {
    int newest = frames.Length - 1, count = Math.Min(earlier, newest);
    var before = new List<object>();
    for (int i = 0; i < count; i++) {
      var f = frames[(int)Math.Round(newest * (double)i / count)];
      before.Add(new Dictionary<string, object> { { "at", f.At }, { "still", Jpeg(f.Px, 85) } });
    }
    string path = Path.Combine(Path.GetTempPath(), "adg-live-" + Process.GetCurrentProcess().Id + "-" + Guid.NewGuid().ToString("N") + ".mp4");
    try {
      if (bitrate > 0) Encode(path, frames, fps, slow, bitrate);
      return new Dictionary<string, object> {
        { "at", frames[frames.Length - 1].At }, { "from", frames[0].At }, { "frames", frames.Length },
        { "width", W }, { "height", H }, { "video", bitrate > 0 ? Convert.ToBase64String(File.ReadAllBytes(path)) : "" }, { "earlier", before }, { "still", Jpeg(frames[newest].Px, quality, label) },
      };
    } finally { try { File.Delete(path); } catch { } }
  }

  /** A clip of the given words, one after another (a frame each): what a model reads back shows whether it sees every frame. */
  public static Dictionary<string, object> Sample(string[] words, int bitrate, int earlier) {
    if (running) throw new Exception("正在录制");
    W = 480; H = 270; Stride = W * 4;
    var frames = new List<Frame>();
    using (var bmp = new Bitmap(W, H, PixelFormat.Format32bppRgb)) using (var font = new Font("Arial", 90, FontStyle.Bold)) {
      for (int i = 0; i < words.Length; i++) {
        using (var g = Graphics.FromImage(bmp)) { g.Clear(Color.White); g.DrawString(words[i], font, Brushes.Black, 150, 60); }
        var px = new byte[Stride * H];
        var data = bmp.LockBits(new Rectangle(0, 0, W, H), ImageLockMode.ReadOnly, PixelFormat.Format32bppRgb);
        Marshal.Copy(data.Scan0, px, 0, px.Length); bmp.UnlockBits(data);
        frames.Add(new Frame { At = i * 100, Px = px });
      }
    }
    return Pack(frames.ToArray(), 10, 10, bitrate, earlier);
  }

  /** A frame drawn by a test instead of recorded. */
  public static void Feed(long at, int width, int height, byte[] px) {
    if (running) throw new Exception("正在录制");
    lock (gate) { if (W != width || H != height) ring.Clear(); W = width; H = height; Stride = W * 4; ring.Add(new Frame { At = at, Px = px }); }
  }

  /**
   * Where the thing at (x, y) of the frame taken at 'at' is now: a click then lands on it, not where the model saw it seconds ago.
   * Most of what is clicked stands still, often in front of a world that moves (buttons and icons over a 3D scene): what is still in
   * its place is clicked there. Only what has left it is followed, its patch frame by frame; lost: it is gone or changed.
   * @returns found, x, y (small-picture pixels), how far it moved and the match (mean difference per channel, 0 = same).
   */
  public static Dictionary<string, object> Track(long at, double x, double y) {
    Frame[] all; int w, h; lock (gate) { all = ring.ToArray(); w = W; h = H; }
    int s = 0; while (s < all.Length && all[s].At < at) s++;
    if (s >= all.Length || all[s].At != at) throw new Exception("那一帧已经不在缓冲里了");
    int px = Math.Max(0, Math.Min(w - 1, (int)x)), py = Math.Max(0, Math.Min(h - 1, (int)y));
    if (Stays(all, s, px, py)) return Place(x, y, 0, 0, 0, all.Length - 1 - s);
    // Sizes are for a picture 768 wide.
    int u = Math.Max(1, (int)Math.Round(Math.Max(w, h) / 768.0)), half = 18 * u, reach = 24 * u;
    // The patch has to lie inside the picture; the place in it stays where it was.
    int x0 = Math.Max(half, Math.Min(w - 1 - half, px)), y0 = Math.Max(half, Math.Min(h - 1 - half, py));
    int cx = x0, cy = y0; double score = 0; byte[] prev = all[s].Px; int lx = x0, ly = y0;
    for (int n = s + 1; n < all.Length; n++) {
      int bx = cx, by = cy; double best = Match(all[s].Px, x0, y0, all[n].Px, cx, cy, half, reach, u, ref bx, ref by);
      if (best > 14) { int qx = cx, qy = cy; double q = Match(prev, lx, ly, all[n].Px, cx, cy, half, reach, u, ref qx, ref qy); if (q < best * 0.6) { best = q; bx = qx; by = qy; } }
      if (best > 30) return new Dictionary<string, object> { { "found", false }, { "score", Math.Round(best, 1) }, { "frames", n - s } };
      cx = bx; cy = by; score = best; prev = all[n].Px; lx = cx; ly = cy;
    }
    return Place(x + cx - x0, y + cy - y0, cx - x0, cy - y0, score, all.Length - 1 - s);
  }

  static Dictionary<string, object> Place(double x, double y, int dx, int dy, double score, int frames) {
    return new Dictionary<string, object> { { "found", true }, { "x", Math.Round(x, 2) }, { "y", Math.Round(y, 2) }, { "moved", Math.Round(Math.Sqrt(dx * dx + dy * dy)) }, { "score", Math.Round(score, 1) }, { "frames", frames } };
  }

  static int Apart(byte[] a, byte[] b, int p) { return Math.Max(Math.Abs(a[p] - b[p]), Math.Max(Math.Abs(a[p + 1] - b[p + 1]), Math.Abs(a[p + 2] - b[p + 2]))); }

  /** Whether what was at (x, y) of frame s is still there, going by a small box around it in some of the frames since. */
  static bool Stays(Frame[] all, int s, int x, int y) {
    int last = all.Length - 1; if (last == s) return true;
    byte[] a = all[s].Px; int u = Math.Max(1, (int)Math.Round(Math.Max(W, H) / 768.0));
    var since = new List<byte[]>(); int count = Math.Min(6, last - s);
    for (int i = 1; i <= count; i++) since.Add(all[s + (int)Math.Round((last - s) * (double)i / count)].Px);
    var near = new Box(a, since, x, y, 7 * u, 2 * u);
    if (near.Same >= near.Total * 0.95) return true;
    // Its signs (letters, edges) are all still there while the rest may change: a see-through button.
    if (near.Kept >= near.Total * 0.06 && near.Kept >= near.Signs * 0.6 && near.InnerKept >= near.Inner * 0.4) return true;
    // Everything around has moved and a few signs have not: they are in front of the world, and so is an empty spot beside them.
    // A little outside the button counts too: a model aims a few pixels off, and following the world from there ends far away.
    if (Around(a, since, x, y, u) >= 0.4 && (near.Holds(0.06) || new Box(a, since, x, y, 14 * u, u).Holds(0.03))) return true;
    // The same picture brighter or darker: a button that glows.
    return near.Alike >= 0.9;
  }

  /** What became of the pixels around a place: the same all the time; those that differ from the box's own middle colour (signs), and which of them were kept; how alike its first and last look are apart from brightness. */
  sealed class Box {
    public int Total, Same, Signs, Kept, Inner, InnerKept, Lost, Strange; public double Alike;
    /** Enough signs kept, and not by chance: on another page that opened here, their colour is missing in places and turns up in others. */
    public bool Holds(double part) { return Kept >= Total * part && Kept > Lost + Strange; }
    public Box(byte[] a, List<byte[]> since, int x, int y, int half, int core) {
      byte[] now = since[since.Count - 1];
      int left = Math.Max(0, x - half), right = Math.Min(W - 1, x + half), top = Math.Max(0, y - half), bottom = Math.Min(H - 1, y + half);
      Total = (right - left + 1) * (bottom - top + 1);
      var bins = new int[3, 256];
      for (int v = top; v <= bottom; v++) for (int w = left; w <= right; w++) for (int c = 0; c < 3; c++) bins[c, a[v * Stride + w * 4 + c]]++;
      var middle = new int[3]; for (int c = 0; c < 3; c++) { int sum = 0, m = 0; while ((sum += bins[c, m]) * 2 < Total) m++; middle[c] = m; }
      double sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0; var sign = new double[3];
      for (int v = top; v <= bottom; v++) for (int w = left; w <= right; w++) {
        int p = v * Stride + w * 4, most = 0; foreach (var f in since) most = Math.Max(most, Apart(a, f, p));
        if (most <= 10) Same++;
        if (Math.Max(Math.Abs(a[p] - middle[0]), Math.Max(Math.Abs(a[p + 1] - middle[1]), Math.Abs(a[p + 2] - middle[2]))) >= 35) { Signs++; if (most <= 25) { Kept++; for (int c = 0; c < 3; c++) sign[c] += a[p + c]; } }
        if (Math.Abs(w - x) <= core && Math.Abs(v - y) <= core) { Inner++; if (most <= 25) InnerKept++; }
        double la = a[p] + 2 * a[p + 1] + a[p + 2], lb = now[p] + 2 * now[p + 1] + now[p + 2]; sa += la; sb += lb; saa += la * la; sbb += lb * lb; sab += la * lb;
      }
      for (int v = top; v <= bottom && Kept > 0; v++) for (int w = left; w <= right; w++) {
        int p = v * Stride + w * 4; bool then = true, still = true;
        for (int c = 0; c < 3; c++) { double k = sign[c] / Kept; if (Math.Abs(a[p + c] - k) > 40) then = false; if (Math.Abs(now[p + c] - k) > 40) still = false; }
        if (then && !still) Lost++; else if (still && !then) Strange++;
      }
      double va = saa / Total - sa / Total * (sa / Total), vb = sbb / Total - sb / Total * (sb / Total);
      Alike = va > 24 * 24 && vb > 24 * 24 ? (sab / Total - sa / Total * (sb / Total)) / Math.Sqrt(va * vb) : 0;
    }
  }

  /** How much of what is around a place has changed since (0-1). */
  static double Around(byte[] a, List<byte[]> since, int x, int y, int u) {
    int changed = 0, count = 0;
    for (int dv = -36; dv <= 36; dv += 4) for (int dw = -36; dw <= 36; dw += 4) {
      if (Math.Abs(dv) < 16 && Math.Abs(dw) < 16) continue;
      int w = x + dw * u, v = y + dv * u; if (w < 0 || v < 0 || w >= W || v >= H) continue;
      int p = v * Stride + w * 4, most = 0; foreach (var f in since) most = Math.Max(most, Apart(a, f, p));
      count++; if (most > 25) changed++;
    }
    return count == 0 ? 0 : (double)changed / count;
  }

  static double Match(byte[] a, int ax, int ay, byte[] b, int bx, int by, int half, int reach, int u, ref int ox, ref int oy) {
    double best = double.MaxValue; int fx = bx, fy = by, grid = 3 * u;
    for (int pass = 0; pass < 2; pass++) {
      int step = pass == 0 ? grid : 1, r = pass == 0 ? reach : grid - 1, mx = fx, my = fy;
      for (int dy = -r; dy <= r; dy += step) for (int dx = -r; dx <= r; dx += step) {
        int tx = mx + dx, ty = my + dy; if (tx < half || ty < half || tx >= W - half || ty >= H - half) continue;
        long sum = 0; int count = 0;
        for (int v = -half; v <= half; v += grid) { int p = (ay + v) * Stride + (ax - half) * 4, q = (ty + v) * Stride + (tx - half) * 4; for (int k = -half; k <= half; k += grid, p += 4 * grid, q += 4 * grid) { sum += Math.Abs(a[p] - b[q]) + Math.Abs(a[p + 1] - b[q + 1]) + Math.Abs(a[p + 2] - b[q + 2]); count += 3; } }
        double d = (double)sum / count + 0.02 / u * Math.Sqrt((tx - bx) * (tx - bx) + (ty - by) * (ty - by)); // the nearer of two that look the same
        if (d < best) { best = d; fx = tx; fy = ty; }
      }
    }
    ox = fx; oy = fy; return best;
  }

  // Media Foundation, only what a sink writer needs. Unused slots keep the vtable's order.
  [ComImport, Guid("2cd2d921-c447-44a7-a13c-4adabfc247e3"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMFAttributes {
    void a0(); void a1(); void a2(); void a3(); void a4(); void a5(); void a6(); void a7(); void a8(); void a9(); void a10(); void a11(); void a12(); void a13(); void a14(); void a15(); void a16(); void a17();
    void SetUINT32([In] ref Guid key, int value); void SetUINT64([In] ref Guid key, long value); void SetDouble([In] ref Guid key, double value); void SetGUID([In] ref Guid key, [In] ref Guid value);
    void b0(); void b1(); void b2(); void b3(); void b4(); void b5(); void b6(); void b7();
  }
  [ComImport, Guid("44ae0fa8-ea31-4109-8d2e-4cae4997c555"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMFMediaType {
    void a0(); void a1(); void a2(); void a3(); void a4(); void a5(); void a6(); void a7(); void a8(); void a9(); void a10(); void a11(); void a12(); void a13(); void a14(); void a15(); void a16(); void a17();
    void SetUINT32([In] ref Guid key, int value); void SetUINT64([In] ref Guid key, long value); void SetDouble([In] ref Guid key, double value); void SetGUID([In] ref Guid key, [In] ref Guid value);
    void b0(); void b1(); void b2(); void b3(); void b4(); void b5(); void b6(); void b7();
  }
  [ComImport, Guid("045FA593-8799-42b8-BC8D-8968C6453507"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMFMediaBuffer { void Lock(out IntPtr p, out int max, out int cur); void Unlock(); void GetCurrentLength(out int n); void SetCurrentLength(int n); void GetMaxLength(out int n); }
  [ComImport, Guid("c40a00f2-b93a-4d80-ae8c-5a1c634f58e4"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMFSample {
    void a0(); void a1(); void a2(); void a3(); void a4(); void a5(); void a6(); void a7(); void a8(); void a9(); void a10(); void a11(); void a12(); void a13(); void a14(); void a15(); void a16(); void a17();
    void c0(); void c1(); void c2(); void c3();
    void b0(); void b1(); void b2(); void b3(); void b4(); void b5(); void b6(); void b7();
    void GetSampleFlags(out int f); void SetSampleFlags(int f); void GetSampleTime(out long t); void SetSampleTime(long t); void GetSampleDuration(out long t); void SetSampleDuration(long t);
    void d0(); void d1(); void d2(); void AddBuffer(IMFMediaBuffer b);
  }
  [ComImport, Guid("3137f1cd-fe5e-4805-a5d8-fb477448cb3d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMFSinkWriter {
    void AddStream(IMFMediaType t, out int index); void SetInputMediaType(int index, IMFMediaType t, IMFAttributes p); void BeginWriting(); void WriteSample(int index, IMFSample s);
    void SendStreamTick(int i, long t); void PlaceMarker(int i, IntPtr c); void NotifyEndOfSegment(int i); void Flush(int i); void Finalize_();
  }
  [DllImport("mfplat.dll", PreserveSig = false)] static extern void MFStartup(int version, int flags);
  [DllImport("mfplat.dll", PreserveSig = false)] static extern void MFCreateMediaType(out IMFMediaType t);
  [DllImport("mfplat.dll", PreserveSig = false)] static extern void MFCreateAttributes(out IMFAttributes a, int n);
  [DllImport("mfplat.dll", PreserveSig = false)] static extern void MFCreateSample(out IMFSample s);
  [DllImport("mfplat.dll", PreserveSig = false)] static extern void MFCreateMemoryBuffer(int n, out IMFMediaBuffer b);
  [DllImport("mfreadwrite.dll", PreserveSig = false, CharSet = CharSet.Unicode)] static extern void MFCreateSinkWriterFromURL(string url, IntPtr stream, IMFAttributes a, out IMFSinkWriter w);

  static bool started;
  static void U32(IMFMediaType t, string k, int v) { var g = new Guid(k); t.SetUINT32(ref g, v); }
  static void U64(IMFMediaType t, string k, int hi, int lo) { var g = new Guid(k); t.SetUINT64(ref g, ((long)hi << 32) | (uint)lo); }
  static void Gd(IMFMediaType t, string k, string v) { var g = new Guid(k); var x = new Guid(v); t.SetGUID(ref g, ref x); }
  static IMFMediaType Type(string subtype, int fps, double slow) {
    IMFMediaType t; MFCreateMediaType(out t);
    Gd(t, "48eba18e-f8c9-4687-bf11-0a74c9f96a8f", "73646976-0000-0010-8000-00AA00389B71"); Gd(t, "f7e34c9a-42e8-4714-b74b-cb29d72c35e5", subtype);
    U32(t, "e2724bb8-e676-4806-b4b2-a8d6efb44ccd", 2); U64(t, "1652c33d-d6b2-4012-b834-72030849a37d", W, H); U64(t, "c459a2e8-3d2c-4e44-b132-fee5156c7bb0", fps * 1000, (int)(1000 * slow)); U64(t, "c6376a1e-8d0a-4027-be45-6d9a0ad39bb6", 1, 1);
    return t;
  }
  static void Encode(string path, Frame[] frames, int fps, double slow, int bitrate) {
    if (!started) { MFStartup(0x00020070, 1); started = true; }
    IMFAttributes attrs; MFCreateAttributes(out attrs, 1);
    // Without this the writer holds samples back to real time.
    var throttle = new Guid("08b845d8-2b74-4afe-9d53-be16d2d5ae4f"); attrs.SetUINT32(ref throttle, 1);
    IMFSinkWriter w; MFCreateSinkWriterFromURL(path, IntPtr.Zero, attrs, out w);
    try {
      var o = Type("34363248-0000-0010-8000-00AA00389B71", fps, slow); U32(o, "20332624-fb0d-4d9e-bd0d-cbf6786c102e", bitrate);
      int s; w.AddStream(o, out s);
      var i = Type("00000016-0000-0010-8000-00AA00389B71", fps, slow); U32(i, "644b4e48-1e02-4516-b0eb-c01ca9d49ac6", Stride);
      w.SetInputMediaType(s, i, null); w.BeginWriting();
      long dur = (long)(10000000.0 / fps * slow);
      for (int n = 0; n < frames.Length; n++) {
        IMFMediaBuffer b; MFCreateMemoryBuffer(frames[n].Px.Length, out b);
        IntPtr p; int max, cur; b.Lock(out p, out max, out cur); Marshal.Copy(frames[n].Px, 0, p, frames[n].Px.Length); b.Unlock(); b.SetCurrentLength(frames[n].Px.Length);
        IMFSample sm; MFCreateSample(out sm); sm.AddBuffer(b);
        // Evenly spaced: a frame the capture was late with must not make two fall into one sampled second.
        sm.SetSampleTime(n * dur); sm.SetSampleDuration(dur);
        w.WriteSample(s, sm);
        Marshal.ReleaseComObject(sm); Marshal.ReleaseComObject(b);
      }
      w.Finalize_();
    } finally { Marshal.ReleaseComObject(w); Marshal.ReleaseComObject(attrs); }
  }

  // Input.
  [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit)] struct InputUnion { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public InputUnion u; }
  [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint count, INPUT[] inputs, int size);
  [DllImport("user32.dll")] static extern uint MapVirtualKeyW(uint code, uint type);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);

  const int MOVED = 40;
  static volatile string taken;
  static volatile bool armed, sent;
  static int[] expected;
  static double quietUntil;
  static readonly List<ushort> held = new List<ushort>();
  static readonly HashSet<ushort> extended = new HashSet<ushort> { 0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2D, 0x2E, 0x5B };

  static void Emit(INPUT input) {
    if (SendInput(1, new INPUT[] { input }, Marshal.SizeOf(typeof(INPUT))) != 1) throw new Exception("SendInput 被拒绝（可能是桌面被锁定，或游戏以管理员身份运行而本程序不是）");
  }
  static void Mouse(uint flags, int dx, int dy, int data) { var i = new INPUT { type = 0 }; i.u.mi.dwFlags = flags; i.u.mi.dx = dx; i.u.mi.dy = dy; i.u.mi.mouseData = (uint)data; Emit(i); }
  static void KeyEvent(ushort vk, bool up) { var i = new INPUT { type = 1 }; i.u.ki.wScan = (ushort)MapVirtualKeyW(vk, 0); i.u.ki.dwFlags = 0x8u | (up ? 0x2u : 0u) | (extended.Contains(vk) ? 0x1u : 0u); Emit(i); }

  /** Whether the person took the mouse, or another program came to the front, since the last input. Called at every frame and before every input. */
  static void Watch() {
    if (!armed || taken != null || clock.Elapsed.TotalMilliseconds < quietUntil) return;
    uint pid; GetWindowThreadProcessId(GetForegroundWindow(), out pid);
    if (pid != owner) { taken = "window"; Release(); return; }
    // Until something was sent the mouse is still the person's: they may just have clicked to allow this.
    if (!sent) return;
    var at = AdgWin.CursorPos();
    if (at == null) return;
    // The first look after an input: where the pointer is now, wherever a game put it, is the starting point.
    if (expected == null) { expected = at; return; }
    if (Math.Abs(at[0] - expected[0]) > MOVED || Math.Abs(at[1] - expected[1]) > MOVED) { taken = "mouse"; Release(); }
  }

  /** Bring the window to the front before the first look: that takes up to half a second, too long between finding a place and clicking it. */
  public static void Front() {
    if (fault != null) throw new Exception(fault);
    if (!AdgWin.Focus(window.ToInt64())) throw new Exception("没能把窗口切到最前面");
    quietUntil = clock.Elapsed.TotalMilliseconds + 300;
    armed = true;
  }

  /** The person had taken over and asked for more since: control is taken again, the window in front, and the mouse is theirs until the next input. */
  public static void Again() { taken = null; sent = false; expected = null; armed = false; Front(); }

  static void Before() {
    if (fault != null) throw new Exception(fault);
    if (!armed) Front(); else Watch();
    if (taken != null) throw new Exception("TAKEN " + taken);
    quietUntil = double.MaxValue;
  }
  static void After() { sent = true; expected = null; quietUntil = clock.Elapsed.TotalMilliseconds + 150; }

  static int[] Screen(double x, double y) {
    lock (gate) {
      int w = area.Right - area.Left, h = area.Bottom - area.Top;
      return new int[] { area.Left + Math.Max(0, Math.Min(w - 1, (int)(x * w / W))), area.Top + Math.Max(0, Math.Min(h - 1, (int)(y * h / H))) };
    }
  }

  /** x, y in the small picture. Pressed for a moment: a game that reads the mouse once a frame misses a click without length. */
  public static void Click(double x, double y, bool right, int times) {
    Before();
    try {
      var p = Screen(x, y); SetCursorPos(p[0], p[1]); Thread.Sleep(20);
      for (int n = 0; n < times; n++) { if (n > 0) Thread.Sleep(60); Mouse(right ? 0x8u : 0x2u, 0, 0, 0); Thread.Sleep(40); Mouse(right ? 0x10u : 0x4u, 0, 0, 0); }
    } finally { After(); }
  }

  public static void Drag(double x1, double y1, double x2, double y2, int ms) {
    Before();
    try {
      var a = Screen(x1, y1); var b = Screen(x2, y2);
      SetCursorPos(a[0], a[1]); Thread.Sleep(20); Mouse(0x2, 0, 0, 0);
      try { int steps = Math.Max(5, ms / 15); for (int i = 1; i <= steps; i++) { SetCursorPos(a[0] + (b[0] - a[0]) * i / steps, a[1] + (b[1] - a[1]) * i / steps); Thread.Sleep(Math.Max(1, ms / steps)); } }
      finally { Mouse(0x4, 0, 0, 0); }
    } finally { After(); }
  }

  public static void Scroll(double x, double y, int notches) {
    Before();
    try { var p = Screen(x, y); SetCursorPos(p[0], p[1]); Mouse(0x800, 0, 0, notches * 120); } finally { After(); }
  }

  /** Turn the view: relative movement in small steps, as a hand makes it. */
  public static void Move(int dx, int dy) {
    Before();
    try { int steps = Math.Max(1, Math.Max(Math.Abs(dx), Math.Abs(dy)) / 20); for (int i = 1; i <= steps; i++) { Mouse(0x1, dx * i / steps - dx * (i - 1) / steps, dy * i / steps - dy * (i - 1) / steps, 0); Thread.Sleep(5); } }
    finally { After(); }
  }

  public static void Key(ushort[] vks, bool up) {
    if (up) {
      if (vks.Length == 0) { Release(); return; }
      lock (held) for (int i = vks.Length - 1; i >= 0; i--) if (held.Remove(vks[i])) KeyEvent(vks[i], true);
      return;
    }
    Before();
    try { lock (held) foreach (var vk in vks) { if (!held.Contains(vk)) held.Add(vk); KeyEvent(vk, false); } } finally { After(); }
  }

  /** Let go of every key held down. */
  public static void Release() {
    lock (held) { foreach (var vk in held) { try { KeyEvent(vk, true); } catch { } } held.Clear(); }
  }
}

static class LiveProgram {
  static int I(Dictionary<string, object> d, string k, int fallback) { object v; return d.TryGetValue(k, out v) && v != null ? (int)Math.Round(Convert.ToDouble(v, CultureInfo.InvariantCulture)) : fallback; }
  static double F(Dictionary<string, object> d, string k) { object v; return d.TryGetValue(k, out v) && v != null ? Convert.ToDouble(v, CultureInfo.InvariantCulture) : 0; }
  static ushort[] Keys(Dictionary<string, object> d) { var list = new List<ushort>(); foreach (object v in (System.Collections.IEnumerable)d["vks"]) list.Add(Convert.ToUInt16(v, CultureInfo.InvariantCulture)); return list.ToArray(); }

  static object Run(Dictionary<string, object> q) {
    switch ((string)q["op"]) {
      case "start": return AdgLive.Start(Convert.ToInt64(q["hwnd"], CultureInfo.InvariantCulture), I(q, "fps", 10), I(q, "maxEdge", 768), I(q, "bigEdge", 0), I(q, "seconds", 8), I(q, "minimized", 0) != 0);
      case "front": AdgLive.Front(); return true;
      case "again": AdgLive.Again(); return true;
      case "state": return AdgLive.State();
      case "look": return AdgLive.Look(I(q, "ms", 1500), I(q, "fps", 10), I(q, "slow", 10), I(q, "bitrate", 1500000), I(q, "earlier", 0), I(q, "quality", 85), q.ContainsKey("label") ? (string)q["label"] : null, q.ContainsKey("sharp") && (bool)q["sharp"]);
      case "sample": { var words = new List<string>(); foreach (object w in (System.Collections.IEnumerable)q["words"]) words.Add((string)w); return AdgLive.Sample(words.ToArray(), I(q, "bitrate", 800000), I(q, "earlier", 0)); }
      case "feed": AdgLive.Feed(Convert.ToInt64(q["at"], CultureInfo.InvariantCulture), I(q, "width", 0), I(q, "height", 0), Convert.FromBase64String((string)q["px"])); return true;
      case "track": return AdgLive.Track(Convert.ToInt64(q["at"], CultureInfo.InvariantCulture), F(q, "x"), F(q, "y"));
      case "click": AdgLive.Click(F(q, "x"), F(q, "y"), q.ContainsKey("right") && (bool)q["right"], I(q, "times", 1)); return true;
      case "drag": AdgLive.Drag(F(q, "x1"), F(q, "y1"), F(q, "x2"), F(q, "y2"), I(q, "ms", 400)); return true;
      case "scroll": AdgLive.Scroll(F(q, "x"), F(q, "y"), I(q, "notches", 0)); return true;
      case "move": AdgLive.Move(I(q, "dx", 0), I(q, "dy", 0)); return true;
      case "keyDown": AdgLive.Key(Keys(q), false); return true;
      case "keyUp": AdgLive.Key(Keys(q), true); return true;
      case "stop": AdgLive.Stop(); return true;
      default: throw new Exception("unknown op " + q["op"]);
    }
  }

  static void Main() {
    AdgWin.InitDpi();
    var json = new JavaScriptSerializer(); json.MaxJsonLength = int.MaxValue;
    var input = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
    var output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
    string line;
    while ((line = input.ReadLine()) != null) {
      object id = null, result = null; string error = null;
      try { var q = (Dictionary<string, object>)json.DeserializeObject(line); id = q["id"]; result = Run(q); } catch (Exception ex) { error = ex.Message; }
      output.Write(json.Serialize(new Dictionary<string, object> { { "id", id }, { "result", result }, { "error", error } })); output.Write('\n'); output.Flush();
    }
    AdgLive.Stop();
  }
}
`
