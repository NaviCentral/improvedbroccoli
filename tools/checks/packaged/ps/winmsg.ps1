param(
  [int]$ProcId,
  [string]$Action = 'list'
)
# Windows of one process. -Action list prints its visible top-level windows; -Action close posts WM_CLOSE (the same message the window's
# close button sends) to the largest visible Chrome_WidgetWin_1 window of the process, which is improvedbroccoli's main window, and only when the
# process is named improvedbroccoli.
# Prints one JSON line:
#   list:  {"windows":[{"hwnd":n,"class":"..","title":"..","x":n,"y":n,"w":n,"h":n}]}  (physical pixels)
#   close: {"result":"posted"|"no-window"|"not-improvedbroccoli"}
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public class WM {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr context);
  // Per-monitor v2 awareness (-4), as Electron's; the older system-aware call is the fallback when that fails.
  public static void Aware() {
    try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; } catch (EntryPointNotFoundException) { }
    SetProcessDPIAware();
  }
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc p, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, UIntPtr w, IntPtr l);
  public class Info {
    public long Hwnd; public string Class; public string Title; public bool Visible; public int X, Y, W, H;
    public long Area { get { return (long)W * H; } }
  }
  // Every top-level window of the process (visible or not), in z-order, top first.
  public static List<Info> Windows(uint pid) {
    var found = new List<Info>();
    EnumWindows((h, l) => {
      uint p; GetWindowThreadProcessId(h, out p);
      if (p != pid) return true;
      var cls = new StringBuilder(256); GetClassName(h, cls, 256);
      var title = new StringBuilder(1024); GetWindowText(h, title, 1024);
      RECT r; GetWindowRect(h, out r);
      var i = new Info();
      i.Hwnd = h.ToInt64(); i.Class = cls.ToString(); i.Title = title.ToString(); i.Visible = IsWindowVisible(h);
      i.X = r.L; i.Y = r.T; i.W = r.R - r.L; i.H = r.B - r.T;
      found.Add(i);
      return true;
    }, IntPtr.Zero);
    return found;
  }
  public static bool Close(long hwnd) { return PostMessage(new IntPtr(hwnd), 0x10, UIntPtr.Zero, IntPtr.Zero); } // WM_CLOSE
}
"@
[WM]::Aware()

if ($ProcId -le 0 -or ($Action -ne 'list' -and $Action -ne 'close')) {
  @{ error = "bad arguments: -ProcId N -Action list|close" } | ConvertTo-Json -Compress
  exit 2
}

$all = [WM]::Windows([uint32]$ProcId)
if ($Action -eq 'list') {
  $rows = @()
  foreach ($w in $all) {
    if (-not $w.Visible) { continue }
    $rows += @{ hwnd = $w.Hwnd; class = $w.Class; title = $w.Title; x = $w.X; y = $w.Y; w = $w.W; h = $w.H }
  }
  @{ windows = [object[]]$rows } | ConvertTo-Json -Compress -Depth 4
  exit 0
}

# close: only ever for a improvedbroccoli process (other programs, VS Code and Edge among them, use the same window class), and only for a
# visible window; a stale or recycled pid is refused.
$proc = Get-Process -Id $ProcId -ErrorAction SilentlyContinue
if ($null -eq $proc -or $proc.ProcessName -ne 'improvedbroccoli') {
  @{ result = 'not-improvedbroccoli' } | ConvertTo-Json -Compress
  exit 0
}
$target = $null
foreach ($w in $all) {
  if (-not $w.Visible) { continue }
  if ($w.Class -ne 'Chrome_WidgetWin_1') { continue }
  if ($null -eq $target -or $w.Area -gt $target.Area) { $target = $w }
}
if ($null -eq $target) {
  @{ result = 'no-window' } | ConvertTo-Json -Compress
  exit 0
}
if ([WM]::Close($target.Hwnd)) { @{ result = 'posted' } | ConvertTo-Json -Compress } else { @{ result = 'no-window' } | ConvertTo-Json -Compress }
exit 0
