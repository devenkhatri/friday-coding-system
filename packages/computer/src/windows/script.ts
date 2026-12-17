// The Windows host: a Windows PowerShell 5.1 script that compiles one C# class
// (FridayHost) with Add-Type at start, writes the ready line, then answers one JSON
// request per stdin line with one JSON reply per stdout line (see ../protocol.ts).
//
// It is kept as String.raw so backslashes reach PowerShell and C# untouched. That
// means the script may contain neither a backtick nor a dollar sign followed by an
// opening brace: write [char]10 rather than a backtick escape, and never use
// PowerShell's braced variable syntax. It must stay ASCII (Windows PowerShell reads
// a script without a byte order mark in the ANSI code page); index.test.ts checks.

export const WINDOWS_HOST_SCRIPT: string = String.raw`# Friday's computer host for Windows. Generated from packages/computer/src/windows/script.ts; edit it there.
# Reads one JSON request per stdin line, writes one JSON reply per stdout line.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$script:clock = [System.Diagnostics.Stopwatch]::StartNew()

# UTF-8 both ways, without a byte order mark. Either setter can throw when there is no console at all.
$utf8 = New-Object System.Text.UTF8Encoding($false)
try { [Console]::InputEncoding = $utf8 } catch { }
try { [Console]::OutputEncoding = $utf8 } catch { }

Add-Type -AssemblyName System.Drawing, System.Windows.Forms, UIAutomationClient, UIAutomationTypes, WindowsBase
$references = @(
  [System.Drawing.Bitmap].Assembly.Location,
  [System.Windows.Forms.Screen].Assembly.Location,
  [System.Windows.Automation.AutomationElement].Assembly.Location,
  [System.Windows.Automation.ControlType].Assembly.Location,
  [System.Windows.Rect].Assembly.Location
)

$source = @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;
using System.Windows.Forms;

public static class FridayHost {
    // DPI awareness: once set, every coordinate below (screens, windows, UI Automation
    // bounds, SendInput) is a physical pixel of the virtual screen. Per-monitor v2 where
    // Windows has it (10 1703 and later), system-wide awareness before that.
    [DllImport("user32.dll", SetLastError = true)] private static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] private static extern bool SetProcessDPIAware();
    private static readonly IntPtr DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = new IntPtr(-4);

    // Top-level windows: enumerate them, read their title, bounds and owning process,
    // and bring one to the front.
    private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);
    [DllImport("user32.dll")] private static extern bool IsWindow(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowTextLength(IntPtr hWnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int maxCount);
    [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern bool ShowWindow(IntPtr hWnd, int command);

    // DWM: a window can be "visible" yet cloaked (a suspended Store app, a window on
    // another virtual desktop); those are left out of window.list.
    [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr hWnd, int attribute, out int value, int size);

    // Synthetic input: mouse and keyboard events through SendInput, the virtual screen's
    // extent to normalise absolute moves, scan codes for virtual keys, and the current
    // key state so release only lifts what is actually down.
    [DllImport("user32.dll", SetLastError = true)] private static extern uint SendInput(uint count, INPUT[] inputs, int size);
    [DllImport("user32.dll")] private static extern int GetSystemMetrics(int index);
    [DllImport("user32.dll")] private static extern uint MapVirtualKey(uint code, uint mapType);
    [DllImport("user32.dll")] private static extern short GetAsyncKeyState(int virtualKey);

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }

    [StructLayout(LayoutKind.Sequential)]
    public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }

    [StructLayout(LayoutKind.Explicit)]
    public struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }

    [StructLayout(LayoutKind.Sequential)]
    public struct INPUT { public uint type; public INPUTUNION u; }

    private const uint INPUT_MOUSE = 0;
    private const uint INPUT_KEYBOARD = 1;
    private const uint MOUSEEVENTF_MOVE = 0x0001;
    private const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    private const uint MOUSEEVENTF_LEFTUP = 0x0004;
    private const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    private const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    private const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
    private const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
    private const uint MOUSEEVENTF_WHEEL = 0x0800;
    private const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;
    private const uint MOUSEEVENTF_ABSOLUTE = 0x8000;
    private const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
    private const uint KEYEVENTF_KEYUP = 0x0002;
    private const uint KEYEVENTF_UNICODE = 0x0004;
    private const ushort VK_SHIFT = 0x10, VK_CONTROL = 0x11, VK_MENU = 0x12, VK_LWIN = 0x5B, VK_RWIN = 0x5C;
    private const ushort VK_LSHIFT = 0xA0, VK_RSHIFT = 0xA1, VK_LCONTROL = 0xA2, VK_RCONTROL = 0xA3, VK_LMENU = 0xA4, VK_RMENU = 0xA5;
    private const ushort VK_RETURN = 0x0D, VK_TAB = 0x09;
    private const long TreeBudgetMs = 8000;

    private static readonly Dictionary<string, ushort> ModifierKeys = new Dictionary<string, ushort> {
        { "ctrl", VK_CONTROL }, { "control", VK_CONTROL }, { "alt", VK_MENU }, { "shift", VK_SHIFT }, { "win", VK_LWIN }
    };

    private static readonly Dictionary<string, ushort> NamedKeys = new Dictionary<string, ushort> {
        { "enter", 0x0D }, { "return", 0x0D }, { "tab", 0x09 }, { "esc", 0x1B }, { "escape", 0x1B }, { "space", 0x20 },
        { "backspace", 0x08 }, { "delete", 0x2E }, { "del", 0x2E }, { "insert", 0x2D }, { "home", 0x24 }, { "end", 0x23 },
        { "pageup", 0x21 }, { "pagedown", 0x22 }, { "left", 0x25 }, { "up", 0x26 }, { "right", 0x27 }, { "down", 0x28 }
    };

    public static string Init() {
        bool perMonitor = false;
        try { perMonitor = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2); }
        catch (EntryPointNotFoundException) { perMonitor = false; } // older than Windows 10 1703
        if (perMonitor) return "per-monitor-v2";
        SetProcessDPIAware();
        return "system";
    }

    // ---- Displays and screenshots ----

    public static Dictionary<string, object> Ready() {
        var displays = new List<object>();
        foreach (Screen s in Screen.AllScreens) {
            displays.Add(new Dictionary<string, object> {
                { "id", s.DeviceName }, { "x", s.Bounds.X }, { "y", s.Bounds.Y }, { "width", s.Bounds.Width },
                { "height", s.Bounds.Height }, { "scale", 1 }, { "primary", s.Primary }
            });
        }
        return new Dictionary<string, object> { { "event", "ready" }, { "platform", "win32" }, { "displays", displays } };
    }

    public static Dictionary<string, object> ScreenShot(string display) {
        Screen screen = null;
        foreach (Screen s in Screen.AllScreens) {
            bool match = string.IsNullOrEmpty(display) ? s.Primary : string.Equals(s.DeviceName, display, StringComparison.OrdinalIgnoreCase);
            if (match) { screen = s; break; }
        }
        if (screen == null) throw new ArgumentException("no display " + display);
        Rectangle b = screen.Bounds;
        double fit = Math.Min(1.0, 1568.0 / Math.Max(b.Width, b.Height));
        int w = Math.Max(1, (int)Math.Round(b.Width * fit));
        int h = Math.Max(1, (int)Math.Round(b.Height * fit));
        string data;
        using (var full = new Bitmap(b.Width, b.Height, PixelFormat.Format24bppRgb)) {
            using (Graphics g = Graphics.FromImage(full)) {
                g.CopyFromScreen(b.X, b.Y, 0, 0, b.Size, CopyPixelOperation.SourceCopy);
            }
            using (var small = new Bitmap(w, h, PixelFormat.Format24bppRgb)) {
                using (Graphics g = Graphics.FromImage(small))
                using (var attributes = new ImageAttributes()) {
                    g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                    g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                    g.CompositingQuality = CompositingQuality.HighQuality;
                    attributes.SetWrapMode(WrapMode.TileFlipXY); // no dark seam along the edges
                    g.DrawImage(full, new Rectangle(0, 0, w, h), 0, 0, b.Width, b.Height, GraphicsUnit.Pixel, attributes);
                }
                data = Jpeg(small, 70);
            }
        }
        return new Dictionary<string, object> {
            { "data", data }, { "mediaType", "image/jpeg" }, { "width", w }, { "height", h }, { "scale", (double)w / b.Width },
            { "display", new Dictionary<string, object> { { "id", screen.DeviceName }, { "x", b.X }, { "y", b.Y }, { "width", b.Width }, { "height", b.Height } } }
        };
    }

    private static string Jpeg(Bitmap image, long quality) {
        ImageCodecInfo codec = null;
        foreach (ImageCodecInfo c in ImageCodecInfo.GetImageEncoders()) {
            if (c.MimeType == "image/jpeg") { codec = c; break; }
        }
        if (codec == null) throw new InvalidOperationException("no JPEG encoder");
        using (var parameters = new EncoderParameters(1))
        using (var stream = new MemoryStream()) {
            parameters.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, quality);
            image.Save(stream, codec, parameters);
            return Convert.ToBase64String(stream.ToArray());
        }
    }

    // ---- UI Automation ----

    public static Dictionary<string, object> UiTree(long handle, int maxDepth, int maxNodes) {
        IntPtr hWnd = ResolveWindow(handle);
        bool truncated;
        List<object> nodes = Collect(hWnd, maxDepth, maxNodes, out truncated);
        return new Dictionary<string, object> { { "window", WindowSummary(hWnd) }, { "nodes", nodes }, { "truncated", truncated } };
    }

    public static Dictionary<string, object> UiFind(long handle, string text, string role) {
        IntPtr hWnd = ResolveWindow(handle);
        bool truncated;
        var hits = new List<object>();
        foreach (object item in Collect(hWnd, 12, 1000, out truncated)) {
            var node = (Dictionary<string, object>)item;
            if (((string)node["name"]).IndexOf(text, StringComparison.OrdinalIgnoreCase) < 0) continue;
            if (!string.IsNullOrEmpty(role) && !string.Equals((string)node["role"], role, StringComparison.OrdinalIgnoreCase)) continue;
            hits.Add(node);
            if (hits.Count >= 50) break;
        }
        return new Dictionary<string, object> { { "nodes", hits } };
    }

    private static IntPtr ResolveWindow(long handle) {
        IntPtr hWnd = handle == 0 ? GetForegroundWindow() : new IntPtr(handle);
        if (hWnd == IntPtr.Zero) throw new InvalidOperationException("there is no foreground window");
        if (!IsWindow(hWnd)) throw new ArgumentException("no window with handle " + handle);
        return hWnd;
    }

    private static List<object> Collect(IntPtr hWnd, int maxDepth, int maxNodes, out bool truncated) {
        // One cross-process round trip per element instead of one per property.
        var cache = new CacheRequest();
        cache.TreeScope = TreeScope.Element;
        cache.Add(AutomationElement.NameProperty);
        cache.Add(AutomationElement.ControlTypeProperty);
        cache.Add(AutomationElement.AutomationIdProperty);
        cache.Add(AutomationElement.BoundingRectangleProperty);
        cache.Add(AutomationElement.IsEnabledProperty);
        cache.Add(AutomationElement.HasKeyboardFocusProperty);
        cache.Add(AutomationElement.IsOffscreenProperty);
        cache.Add(ValuePattern.ValueProperty);
        AutomationElement root = AutomationElement.FromHandle(hWnd).GetUpdatedCache(cache);
        var nodes = new List<object>();
        truncated = false;
        Walk(root, 0, Math.Max(0, maxDepth), Math.Max(1, maxNodes), cache, nodes, Stopwatch.StartNew(), ref truncated);
        return nodes;
    }

    private static void Walk(AutomationElement element, int depth, int maxDepth, int maxNodes, CacheRequest cache, List<object> nodes, Stopwatch clock, ref bool truncated) {
        if (nodes.Count >= maxNodes || clock.ElapsedMilliseconds > TreeBudgetMs) { truncated = true; return; }
        nodes.Add(Node(element, nodes.Count + 1, depth));
        if (depth >= maxDepth) return;
        TreeWalker walker = TreeWalker.ControlViewWalker;
        AutomationElement child = null;
        try { child = walker.GetFirstChild(element, cache); } catch { child = null; }
        while (child != null) {
            Walk(child, depth + 1, maxDepth, maxNodes, cache, nodes, clock, ref truncated);
            if (truncated) return;
            AutomationElement next = null;
            try { next = walker.GetNextSibling(child, cache); } catch { next = null; }
            child = next;
        }
    }

    // Every read is guarded on its own: UI Automation throws on an element that went stale mid-walk.
    private static Dictionary<string, object> Node(AutomationElement element, int id, int depth) {
        string role = "";
        try {
            role = element.Cached.ControlType.ProgrammaticName;
            if (role.StartsWith("ControlType.")) role = role.Substring("ControlType.".Length);
        }
        catch { role = ""; }
        string name = "";
        try { name = Clip(element.Cached.Name, 120); } catch { }
        string automationId = "";
        try { automationId = Clip(element.Cached.AutomationId, 80); } catch { }
        int x = 0, y = 0, w = 0, h = 0;
        bool noBounds = true;
        try {
            System.Windows.Rect r = element.Cached.BoundingRectangle;
            bool finite = !r.IsEmpty && !double.IsInfinity(r.X) && !double.IsInfinity(r.Y) && !double.IsInfinity(r.Width) && !double.IsInfinity(r.Height)
                && !double.IsNaN(r.X) && !double.IsNaN(r.Y) && !double.IsNaN(r.Width) && !double.IsNaN(r.Height);
            if (finite && r.Width > 0 && r.Height > 0) {
                x = (int)Math.Round(r.X); y = (int)Math.Round(r.Y); w = (int)Math.Round(r.Width); h = (int)Math.Round(r.Height);
                noBounds = false;
            }
        }
        catch { noBounds = true; }
        bool enabled = false;
        try { enabled = element.Cached.IsEnabled; } catch { }
        bool focused = false;
        try { focused = element.Cached.HasKeyboardFocus; } catch { }
        bool offscreen = false;
        try { offscreen = element.Cached.IsOffscreen; } catch { }
        if (noBounds) offscreen = true;
        string value = "";
        try {
            object v = element.GetCachedPropertyValue(ValuePattern.ValueProperty);
            if (v is string) value = Clip((string)v, 200);
        }
        catch { }
        return new Dictionary<string, object> {
            { "id", id }, { "depth", depth }, { "role", role }, { "name", name }, { "automationId", automationId },
            { "x", x }, { "y", y }, { "w", w }, { "h", h }, { "enabled", enabled }, { "focused", focused },
            { "offscreen", offscreen }, { "value", value }
        };
    }

    private static string Clip(string s, int max) {
        if (s == null) return "";
        return s.Length > max ? s.Substring(0, max) : s;
    }

    // ---- Windows ----

    public static Dictionary<string, object> WindowList() {
        var windows = new List<object>();
        var processNames = new Dictionary<uint, string>();
        IntPtr foreground = GetForegroundWindow();
        EnumWindows(delegate(IntPtr hWnd, IntPtr lParam) {
            if (!IsWindowVisible(hWnd) || GetWindowTextLength(hWnd) <= 0 || IsCloaked(hWnd)) return true;
            string title = WindowTitle(hWnd);
            if (title.Length == 0) return true;
            RECT r;
            if (!GetWindowRect(hWnd, out r)) return true;
            windows.Add(new Dictionary<string, object> {
                { "handle", hWnd.ToInt64() }, { "title", title }, { "process", ProcessName(hWnd, processNames) },
                { "x", r.Left }, { "y", r.Top }, { "w", r.Right - r.Left }, { "h", r.Bottom - r.Top }, { "foreground", hWnd == foreground }
            });
            return true;
        }, IntPtr.Zero);
        return new Dictionary<string, object> { { "windows", windows } };
    }

    public static void WindowFocus(long handle) {
        IntPtr hWnd = new IntPtr(handle);
        if (handle == 0 || !IsWindow(hWnd)) throw new ArgumentException("no window with handle " + handle);
        if (IsIconic(hWnd)) ShowWindow(hWnd, 9); // SW_RESTORE
        if (SetForegroundWindow(hWnd)) return;
        // Windows only lets the process that received the last input take the foreground;
        // a no-op Alt tap makes this process that one.
        Send(Key(VK_MENU, false), Key(VK_MENU, true));
        if (!SetForegroundWindow(hWnd)) throw new InvalidOperationException("Windows refused to bring window " + handle + " to the front");
    }

    private static Dictionary<string, object> WindowSummary(IntPtr hWnd) {
        return new Dictionary<string, object> {
            { "handle", hWnd.ToInt64() }, { "title", WindowTitle(hWnd) }, { "process", ProcessName(hWnd, new Dictionary<uint, string>()) }
        };
    }

    private static string WindowTitle(IntPtr hWnd) {
        int length = GetWindowTextLength(hWnd);
        if (length <= 0) return "";
        var text = new StringBuilder(length + 1);
        GetWindowText(hWnd, text, text.Capacity);
        return text.ToString();
    }

    private static bool IsCloaked(IntPtr hWnd) {
        int cloaked;
        return DwmGetWindowAttribute(hWnd, 14, out cloaked, sizeof(int)) == 0 && cloaked != 0; // DWMWA_CLOAKED
    }

    private static string ProcessName(IntPtr hWnd, Dictionary<uint, string> known) {
        uint pid;
        GetWindowThreadProcessId(hWnd, out pid);
        string name;
        if (known.TryGetValue(pid, out name)) return name;
        try {
            using (Process p = Process.GetProcessById((int)pid)) { name = p.ProcessName; }
        }
        catch { name = ""; }
        known[pid] = name;
        return name;
    }

    // ---- Mouse ----

    public static void MouseMove(int x, int y) {
        Send(MoveTo(x, y));
    }

    public static void MouseClick(int x, int y, string button, int count) {
        uint down, up;
        switch (button) {
            case "left": down = MOUSEEVENTF_LEFTDOWN; up = MOUSEEVENTF_LEFTUP; break;
            case "right": down = MOUSEEVENTF_RIGHTDOWN; up = MOUSEEVENTF_RIGHTUP; break;
            case "middle": down = MOUSEEVENTF_MIDDLEDOWN; up = MOUSEEVENTF_MIDDLEUP; break;
            default: throw new ArgumentException("unknown button '" + button + "' (left, right or middle)");
        }
        if (count != 1 && count != 2) throw new ArgumentException("count must be 1 or 2");
        Send(MoveTo(x, y));
        for (int i = 0; i < count; i++) {
            if (i > 0) Thread.Sleep(60);
            Send(Mouse(0, 0, 0, down), Mouse(0, 0, 0, up));
        }
    }

    public static void MouseScroll(int x, int y, int dy) {
        Send(MoveTo(x, y));
        Send(Mouse(0, 0, unchecked((uint)(-120 * dy)), MOUSEEVENTF_WHEEL)); // positive dy scrolls down
    }

    private static INPUT MoveTo(int x, int y) {
        int left = GetSystemMetrics(76), top = GetSystemMetrics(77), width = GetSystemMetrics(78), height = GetSystemMetrics(79);
        if (width <= 0 || height <= 0) throw new InvalidOperationException("the virtual screen has no size");
        return Mouse(Normalize(x - left, width), Normalize(y - top, height), 0, MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK);
    }

    // Absolute input is 0..65535 across the virtual screen; aiming at the pixel's centre keeps
    // Windows' own rounding on the intended pixel.
    private static int Normalize(int offset, int size) {
        double n = Math.Floor((offset + 0.5) * 65536.0 / size);
        return (int)Math.Max(0, Math.Min(65535, n));
    }

    private static INPUT Mouse(int dx, int dy, uint data, uint flags) {
        var input = new INPUT();
        input.type = INPUT_MOUSE;
        input.u.mi.dx = dx;
        input.u.mi.dy = dy;
        input.u.mi.mouseData = data;
        input.u.mi.dwFlags = flags;
        return input;
    }

    // ---- Keyboard ----

    public static void KeyboardType(string text) {
        for (int i = 0; i < text.Length; i++) {
            char c = text[i];
            if (c == '\r' && i + 1 < text.Length && text[i + 1] == '\n') continue; // CRLF is one Enter
            if (c == '\n' || c == '\r') Send(Key(VK_RETURN, false), Key(VK_RETURN, true));
            else if (c == '\t') Send(Key(VK_TAB, false), Key(VK_TAB, true));
            else Send(Unicode(c, false), Unicode(c, true));
            Thread.Sleep(2);
        }
    }

    public static void KeyboardPress(string keys) {
        var modifiers = new List<ushort>();
        ushort key = 0;
        bool haveKey = false;
        foreach (string part in (keys ?? "").ToLowerInvariant().Split('+')) {
            string token = part.Trim();
            if (token.Length == 0) throw new ArgumentException("empty key in '" + keys + "'");
            ushort vk;
            if (ModifierKeys.TryGetValue(token, out vk)) { modifiers.Add(vk); continue; }
            if (haveKey) throw new ArgumentException("more than one non-modifier key in '" + keys + "'");
            key = KeyCode(token);
            haveKey = true;
        }
        if (!haveKey) {
            if (modifiers.Count == 0) throw new ArgumentException("no key given");
            key = modifiers[modifiers.Count - 1]; // a lone modifier, such as "win", is tapped
            modifiers.RemoveAt(modifiers.Count - 1);
        }
        var events = new List<INPUT>();
        foreach (ushort m in modifiers) events.Add(Key(m, false));
        events.Add(Key(key, false));
        events.Add(Key(key, true));
        for (int i = modifiers.Count - 1; i >= 0; i--) events.Add(Key(modifiers[i], true));
        Send(events.ToArray());
    }

    private static ushort KeyCode(string token) {
        ushort vk;
        if (NamedKeys.TryGetValue(token, out vk)) return vk;
        if (token.Length == 1 && token[0] >= 'a' && token[0] <= 'z') return (ushort)(0x41 + (token[0] - 'a'));
        if (token.Length == 1 && token[0] >= '0' && token[0] <= '9') return (ushort)(0x30 + (token[0] - '0'));
        int f;
        if (token.Length >= 2 && token[0] == 'f' && int.TryParse(token.Substring(1), out f) && f >= 1 && f <= 12) return (ushort)(0x70 + f - 1);
        throw new ArgumentException("unknown key '" + token + "'");
    }

    // Keys that live on the extended part of the keyboard; without the flag some apps read them as numpad keys.
    private static bool IsExtended(ushort vk) {
        return (vk >= 0x21 && vk <= 0x28) || vk == 0x2D || vk == 0x2E || vk == VK_LWIN || vk == VK_RWIN || vk == VK_RCONTROL || vk == VK_RMENU;
    }

    private static INPUT Key(ushort vk, bool up) {
        var input = new INPUT();
        input.type = INPUT_KEYBOARD;
        input.u.ki.wVk = vk;
        input.u.ki.wScan = (ushort)MapVirtualKey(vk, 0);
        input.u.ki.dwFlags = (up ? KEYEVENTF_KEYUP : 0) | (IsExtended(vk) ? KEYEVENTF_EXTENDEDKEY : 0);
        return input;
    }

    private static INPUT Unicode(char c, bool up) {
        var input = new INPUT();
        input.type = INPUT_KEYBOARD;
        input.u.ki.wScan = c;
        input.u.ki.dwFlags = KEYEVENTF_UNICODE | (up ? KEYEVENTF_KEYUP : 0);
        return input;
    }

    // Lifts every modifier and mouse button that is down, so a stop never leaves one held.
    // Left and right modifiers are checked one by one: a key-up for the generic code may not
    // lift a held right-hand key.
    public static void Release() {
        var events = new List<INPUT>();
        foreach (ushort vk in new ushort[] { VK_LSHIFT, VK_RSHIFT, VK_LCONTROL, VK_RCONTROL, VK_LMENU, VK_RMENU, VK_LWIN, VK_RWIN }) {
            if ((GetAsyncKeyState(vk) & 0x8000) != 0) events.Add(Key(vk, true));
        }
        if ((GetAsyncKeyState(0x01) & 0x8000) != 0) events.Add(Mouse(0, 0, 0, MOUSEEVENTF_LEFTUP));
        if ((GetAsyncKeyState(0x02) & 0x8000) != 0) events.Add(Mouse(0, 0, 0, MOUSEEVENTF_RIGHTUP));
        if ((GetAsyncKeyState(0x04) & 0x8000) != 0) events.Add(Mouse(0, 0, 0, MOUSEEVENTF_MIDDLEUP));
        if (events.Count > 0) Send(events.ToArray());
    }

    private static void Send(params INPUT[] inputs) {
        uint sent = SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
        if (sent != inputs.Length) {
            throw new InvalidOperationException("SendInput delivered " + sent + " of " + inputs.Length + " events (error " + Marshal.GetLastWin32Error() + ")");
        }
    }
}
'@

Add-Type -TypeDefinition $source -ReferencedAssemblies $references -Language CSharp
# Before anything measures a screen or a window.
$script:dpi = [FridayHost]::Init()

function Write-Line([string]$text) {
  [Console]::Out.WriteLine($text)
  [Console]::Out.Flush()
}

function Get-Arg($a, [string]$name, $default) {
  if ($null -ne $a) {
    $p = $a.PSObject.Properties[$name]
    if ($null -ne $p -and $null -ne $p.Value) { return $p.Value }
  }
  return $default
}

function Get-Int($a, [string]$name) {
  $v = Get-Arg $a $name $null
  if ($null -eq $v) { throw ($name + ' is required') }
  return [int]$v
}

function Get-WindowHandle($a) {
  $w = Get-Arg $a 'window' 'foreground'
  if ($w -is [string] -and ($w -eq 'foreground' -or $w.Trim() -eq '')) { return [long]0 }
  return [long]$w
}

function Get-ErrorText($record) {
  $e = $record.Exception
  while ($e -is [System.Management.Automation.MethodInvocationException] -and $null -ne $e.InnerException) { $e = $e.InnerException }
  return $e.Message
}

function Find-StartMenuLink([string]$name) {
  $roots = @(
    (Join-Path $env:ProgramData 'Microsoft\Windows\Start Menu\Programs'),
    (Join-Path $env:AppData 'Microsoft\Windows\Start Menu\Programs')
  ) | Where-Object { Test-Path -LiteralPath $_ }
  if (@($roots).Count -eq 0) { return $null }
  $links = @(Get-ChildItem -LiteralPath $roots -Filter '*.lnk' -Recurse -ErrorAction SilentlyContinue)
  foreach ($link in $links) {
    if ($link.BaseName -ieq $name) { return $link.FullName }
  }
  foreach ($link in $links) {
    if ($link.BaseName.IndexOf($name, [StringComparison]::OrdinalIgnoreCase) -ge 0) { return $link.FullName }
  }
  return $null
}

# Store apps (Calculator, Photos) have no .lnk and no exe on PATH; Get-StartApps lists them with an AppID that
# shell:AppsFolder can launch. An exact name wins, then the shortest name that contains the request.
function Find-StartApp([string]$name) {
  if (-not (Get-Command Get-StartApps -ErrorAction SilentlyContinue)) { return $null }
  $apps = @(Get-StartApps -ErrorAction SilentlyContinue)
  $exact = @($apps | Where-Object { $_.Name -ieq $name } | Select-Object -First 1)
  if ($exact.Count -gt 0) { return $exact[0] }
  $hits = @($apps | Where-Object { $_.Name.IndexOf($name, [StringComparison]::OrdinalIgnoreCase) -ge 0 } | Sort-Object { $_.Name.Length })
  if ($hits.Count -gt 0) { return $hits[0] }
  return $null
}

# Start-Process joins -ArgumentList with spaces, so an argument holding whitespace is quoted to stay one
# argument: embedded quotes become \", and backslashes before a quote or at the end are doubled.
function Format-Argument([string]$s) {
  if ($s -notmatch '\s') { return $s }
  if ($s.Length -ge 2 -and $s.StartsWith('"') -and $s.EndsWith('"')) { return $s }
  $escaped = ($s -replace '(\\*)"', '$1$1\"') -replace '(\\+)$', '$1$1'
  return '"' + $escaped + '"'
}

function Open-App($a) {
  $name = [string](Get-Arg $a 'name' '')
  if ($name.Trim().Length -eq 0) { throw 'name is required' }
  $argList = @(@(Get-Arg $a 'args' @()) | ForEach-Object { [string]$_ } | Where-Object { $_.Length -gt 0 } | ForEach-Object { Format-Argument $_ })
  $start = @{ FilePath = $name; PassThru = $true; ErrorAction = 'Stop' }
  if ($argList.Count -gt 0) { $start.ArgumentList = $argList }
  $process = $null
  try {
    $process = Start-Process @start
  } catch {
    $first = Get-ErrorText $_
    $link = Find-StartMenuLink $name
    if ($null -ne $link) {
      $start.FilePath = $link
      $process = Start-Process @start
    } else {
      $app = Find-StartApp $name
      if ($null -eq $app) { throw ('could not open ' + $name + ': ' + $first + ' No Start menu entry or installed app matches it either.') }
      $start.FilePath = 'shell:AppsFolder\' + $app.AppID
      $start.Remove('ArgumentList')
      # A Store app launches through the shell, which hands back no process to wrap.
      $start.Remove('PassThru')
      $process = Start-Process @start
    }
  }
  $result = @{ ok = $true }
  if ($null -ne $process) {
    try { $result.pid = $process.Id } catch { }
  }
  return $result
}

function Set-ClipboardText([string]$text) {
  for ($attempt = 1; $attempt -le 3; $attempt++) {
    try {
      if ($text.Length -eq 0) { [System.Windows.Forms.Clipboard]::Clear() } else { Set-Clipboard -Value $text }
      return
    } catch {
      if ($attempt -eq 3) { throw }
      Start-Sleep -Milliseconds 50
    }
  }
}

function Invoke-Op([string]$op, $a) {
  switch -Exact -CaseSensitive ($op) {
    'ping' { return @{ ok = $true; uptimeMs = $script:clock.ElapsedMilliseconds; dpi = $script:dpi } }
    'screen.shot' { return [FridayHost]::ScreenShot([string](Get-Arg $a 'display' '')) }
    'ui.tree' {
      $depth = [Math]::Min(50, [Math]::Max(0, [int](Get-Arg $a 'depth' 12)))
      $max = [Math]::Min(5000, [Math]::Max(1, [int](Get-Arg $a 'max' 400)))
      return [FridayHost]::UiTree((Get-WindowHandle $a), $depth, $max)
    }
    'ui.find' {
      $text = [string](Get-Arg $a 'text' '')
      if ($text.Length -eq 0) { throw 'text is required' }
      return [FridayHost]::UiFind((Get-WindowHandle $a), $text, [string](Get-Arg $a 'role' ''))
    }
    'mouse.move' {
      [FridayHost]::MouseMove((Get-Int $a 'x'), (Get-Int $a 'y'))
      return @{ ok = $true }
    }
    'mouse.click' {
      [FridayHost]::MouseClick((Get-Int $a 'x'), (Get-Int $a 'y'), [string](Get-Arg $a 'button' 'left'), [int](Get-Arg $a 'count' 1))
      return @{ ok = $true }
    }
    'mouse.scroll' {
      [FridayHost]::MouseScroll((Get-Int $a 'x'), (Get-Int $a 'y'), (Get-Int $a 'dy'))
      return @{ ok = $true }
    }
    'keyboard.type' {
      [FridayHost]::KeyboardType([string](Get-Arg $a 'text' ''))
      return @{ ok = $true }
    }
    'keyboard.press' {
      [FridayHost]::KeyboardPress([string](Get-Arg $a 'keys' ''))
      return @{ ok = $true }
    }
    'window.list' { return [FridayHost]::WindowList() }
    'window.focus' {
      $handle = Get-Arg $a 'handle' $null
      if ($null -eq $handle) { throw 'handle is required' }
      [FridayHost]::WindowFocus([long]$handle)
      return @{ ok = $true }
    }
    'app.open' { return Open-App $a }
    'clipboard.get' {
      $text = Get-Clipboard -Raw
      if ($null -eq $text) { $text = '' }
      return @{ text = [string]$text }
    }
    'clipboard.set' {
      Set-ClipboardText ([string](Get-Arg $a 'text' ''))
      return @{ ok = $true }
    }
    'release' {
      [FridayHost]::Release()
      return @{ ok = $true }
    }
    default { throw ('unknown op ' + $op) }
  }
}

Write-Line (ConvertTo-Json -InputObject ([FridayHost]::Ready()) -Compress -Depth 6)

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ($line.Trim().Length -eq 0) { continue }
  $id = 0
  try {
    $request = ConvertFrom-Json -InputObject $line
    $id = [long]$request.id
    $result = Invoke-Op ([string]$request.op) $request.args
    $reply = ConvertTo-Json -InputObject @{ id = $id; ok = $true; result = $result } -Compress -Depth 6
  } catch {
    $reply = ConvertTo-Json -InputObject @{ id = $id; ok = $false; error = (Get-ErrorText $_) } -Compress -Depth 6
  }
  Write-Line $reply
}
exit 0
`;
