param(
  [string]$Action = '',
  [string]$Match = 'improvedbroccoli',
  [int]$ProcId = 0,
  [string]$Item = '',
  [int]$WaitMs = 3000
)
# The tray, through UI Automation. It only looks, except that -Action icon opens Windows 11's hidden-icons overflow when the icon is not
# on the visible taskbar, and -Action close-overflow closes it again (both by invoking the taskbar's "Show Hidden Icons" button).
# Nothing here clicks or types: the caller clicks with click.ps1, whose guard checks the window under the point.
#   -Action icon -Match "improvedbroccoli"
#       Finds improvedbroccoli's tray icon (a SystemTray.NormalButton whose name contains Match) on the visible taskbar, else in the overflow,
#       opening the overflow if it is closed. Prints {"found":true,"name":"..","x":n,"y":n,"pid":n,"overflow":bool} (the centre in
#       physical pixels; pid is the process that owns the window at that point, which is explorer) or {"found":false}. The icon is
#       reported only once it holds still: 300 ms after the first find it is found again and its centre must be the same within 2 px
#       (3 tries), else {"found":false,"detail":"the icon kept moving"}.
#   -Action menuitem -ProcId N -Item "Kill switch: cancel everything now" [-WaitMs 3000]
#       Polls for a UI Automation MenuItem, in a visible top-level window of the process (Electron's tray menu is a popup window of
#       the app's own process), whose name, without '&' and trimmed, equals Item. Prints {"found":true,"name":"..","x":n,"y":n,
#       "enabled":bool} or {"found":false,"items":["every menu item name seen"]}.
#   -Action close-overflow
#       Closes the overflow if it is open. Prints {"result":"closed"|"not-open"|"failed"}.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public class TR {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr context);
  // Per-monitor v2 awareness (-4), as Electron's; the older system-aware call is the fallback when that fails.
  public static void Aware() {
    try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; } catch (EntryPointNotFoundException) { }
    SetProcessDPIAware();
  }
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint flags);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc p, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  public class Win { public long Hwnd; public long Area; }
  // The process that owns the top-level window under the point (0 if none): the same test click.ps1 makes.
  public static uint OwnerAt(int x, int y) {
    POINT p = new POINT(); p.X = x; p.Y = y;
    IntPtr under = WindowFromPoint(p);
    if (under == IntPtr.Zero) return 0;
    IntPtr root = GetAncestor(under, 2); // GA_ROOT
    if (root == IntPtr.Zero) return 0;
    uint pid; GetWindowThreadProcessId(root, out pid);
    return pid;
  }
  public static bool Visible(long hwnd) { return IsWindowVisible(new IntPtr(hwnd)); }
  // The process's visible top-level windows, smallest first.
  public static List<Win> VisibleWindows(uint pid) {
    var list = new List<Win>();
    EnumWindows((h, l) => {
      uint p; GetWindowThreadProcessId(h, out p);
      if (p != pid || !IsWindowVisible(h)) return true;
      RECT r; GetWindowRect(h, out r);
      var w = new Win(); w.Hwnd = h.ToInt64(); w.Area = (long)(r.R - r.L) * (r.B - r.T);
      list.Add(w);
      return true;
    }, IntPtr.Zero);
    list.Sort((a, b) => a.Area.CompareTo(b.Area));
    return list;
  }
}
"@
[TR]::Aware()
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes

$A = [System.Windows.Automation.AutomationElement]
$TS = [System.Windows.Automation.TreeScope]
$CT = [System.Windows.Automation.ControlType]

function Bad([string]$why) {
  @{ error = $why } | ConvertTo-Json -Compress
  exit 2
}

function Prop($property, $value) { New-Object System.Windows.Automation.PropertyCondition($property, $value) }

# The taskbars' root elements (the main one, and one per other monitor).
function Get-Taskbars {
  $cond = New-Object System.Windows.Automation.OrCondition((Prop $A::ClassNameProperty 'Shell_TrayWnd'), (Prop $A::ClassNameProperty 'Shell_SecondaryTrayWnd'))
  @($A::RootElement.FindAll($TS::Children, $cond))
}

# The tray's buttons under a container: icons and the "Show Hidden Icons" chevron are all SystemTray.NormalButton.
function Get-TrayButtons($container) {
  try { @($container.FindAll($TS::Descendants, (Prop $A::ClassNameProperty 'SystemTray.NormalButton'))) } catch { @() }
}

function Has-Rect($e) {
  try { $r = $e.Current.BoundingRectangle; return (-not $r.IsEmpty -and $r.Width -gt 0 -and $r.Height -gt 0) } catch { return $false }
}

# The first button whose name contains the text (any case) and which has a place on screen.
function Find-ByName($buttons, [string]$text) {
  foreach ($b in $buttons) {
    try {
      $n = $b.Current.Name
      if ($n -and $n.IndexOf($text, [StringComparison]::OrdinalIgnoreCase) -ge 0 -and (Has-Rect $b)) { return $b }
    } catch { }
  }
  return $null
}

function Find-Chevron {
  foreach ($bar in (Get-Taskbars)) {
    $c = Find-ByName (Get-TrayButtons $bar) 'Show Hidden Icons'
    if ($null -ne $c) { return $c }
  }
  return $null
}

# The overflow's root window if it is open now, else $null.
function Get-OpenOverflow {
  $cond = Prop $A::ClassNameProperty 'TopLevelWindowForOverflowXamlIsland'
  foreach ($w in @($A::RootElement.FindAll($TS::Children, $cond))) {
    try {
      if ($w.Current.IsOffscreen) { continue }
      $h = [int64]$w.Current.NativeWindowHandle
      if ($h -ne 0 -and -not [TR]::Visible($h)) { continue }
      if (Has-Rect $w) { return $w }
    } catch { }
  }
  return $null
}

function Invoke-Chevron($chevron) {
  $chevron.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
}

function Center($e) {
  $r = $e.Current.BoundingRectangle
  @{ x = [int]($r.X + $r.Width / 2); y = [int]($r.Y + $r.Height / 2) }
}

function Emit-Icon($e, [bool]$overflow) {
  $c = Center $e
  @{ found = $true; name = $e.Current.Name; x = $c.x; y = $c.y; pid = [int][TR]::OwnerAt($c.x, $c.y); overflow = $overflow } | ConvertTo-Json -Compress
  exit 0
}

# Prints the icon only once it holds still (the overflow may still be animating open, or the taskbar re-laying out): after 300 ms the
# icon is found again with $finder (a script block that returns the element or $null) and its centre must be the same within 2 px;
# up to 3 tries, else {"found":false,"detail":"the icon kept moving"}.
function Emit-Stable($finder, $e, [bool]$overflow) {
  for ($try = 0; $try -lt 3; $try++) {
    if ($null -eq $e) { $e = & $finder }
    if ($null -eq $e) { Start-Sleep -Milliseconds 300; continue }
    $c1 = Center $e
    Start-Sleep -Milliseconds 300
    $e2 = & $finder
    if ($null -eq $e2) { $e = $null; continue }
    $c2 = Center $e2
    if ([Math]::Abs($c2.x - $c1.x) -le 2 -and [Math]::Abs($c2.y - $c1.y) -le 2) { Emit-Icon $e2 $overflow }
    $e = $e2
  }
  @{ found = $false; detail = 'the icon kept moving' } | ConvertTo-Json -Compress
  exit 0
}

switch ($Action) {
  'icon' {
    if ($Match.Trim() -eq '') { Bad '-Match is empty' }
    # 1. on the visible taskbar
    foreach ($bar in (Get-Taskbars)) {
      $e = Find-ByName (Get-TrayButtons $bar) $Match
      if ($null -ne $e) { Emit-Stable { Find-ByName (Get-TrayButtons $bar) $Match } $e $false }
    }
    # 2. in the overflow, if it is already open
    $overflowFinder = { $o = Get-OpenOverflow; if ($null -eq $o) { $null } else { Find-ByName (Get-TrayButtons $o) $Match } }
    $ov = Get-OpenOverflow
    if ($null -ne $ov) {
      $e = Find-ByName (Get-TrayButtons $ov) $Match
      if ($null -ne $e) { Emit-Stable $overflowFinder $e $true }
      @{ found = $false } | ConvertTo-Json -Compress
      exit 0
    }
    # 3. open the overflow and look there
    $chev = Find-Chevron
    if ($null -eq $chev) { @{ found = $false } | ConvertTo-Json -Compress; exit 0 }
    Invoke-Chevron $chev
    $watch = [System.Diagnostics.Stopwatch]::StartNew()
    while ($watch.ElapsedMilliseconds -lt 3000) {
      Start-Sleep -Milliseconds 150
      $ov = Get-OpenOverflow
      if ($null -ne $ov) {
        $e = Find-ByName (Get-TrayButtons $ov) $Match
        if ($null -ne $e) { Emit-Stable $overflowFinder $e $true }
      }
    }
    # Not there: put the overflow back as it was found.
    if ($null -ne (Get-OpenOverflow)) {
      $chev = Find-Chevron
      if ($null -ne $chev) { try { Invoke-Chevron $chev } catch { } }
    }
    @{ found = $false } | ConvertTo-Json -Compress
    exit 0
  }
  'menuitem' {
    if ($ProcId -le 0 -or $Item.Trim() -eq '') { Bad 'menuitem needs -ProcId N and -Item text' }
    $want = $Item.Trim()
    $seen = New-Object 'System.Collections.Generic.List[string]'
    $menuCond = Prop $A::ControlTypeProperty $CT::MenuItem
    $watch = [System.Diagnostics.Stopwatch]::StartNew()
    do {
      $wins = [TR]::VisibleWindows([uint32]$ProcId)
      # The largest window is the app's main window (its page is not a menu); skip it unless it is the only one.
      $count = $wins.Count
      for ($i = 0; $i -lt $count; $i++) {
        if ($count -gt 1 -and $i -eq $count - 1) { continue }
        try {
          $root = $A::FromHandle([IntPtr]$wins[$i].Hwnd)
          foreach ($mi in @($root.FindAll($TS::Descendants, $menuCond))) {
            $name = ($mi.Current.Name -replace '&', '').Trim()
            if ($name -ne '' -and -not $seen.Contains($name)) { $seen.Add($name) }
            if ($name -eq $want -and (Has-Rect $mi)) {
              $c = Center $mi
              @{ found = $true; name = $name; x = $c.x; y = $c.y; enabled = [bool]$mi.Current.IsEnabled } | ConvertTo-Json -Compress
              exit 0
            }
          }
        } catch { }
      }
      Start-Sleep -Milliseconds 200
    } while ($watch.ElapsedMilliseconds -lt $WaitMs)
    @{ found = $false; items = [string[]]$seen.ToArray() } | ConvertTo-Json -Compress
    exit 0
  }
  'close-overflow' {
    if ($null -eq (Get-OpenOverflow)) { @{ result = 'not-open' } | ConvertTo-Json -Compress; exit 0 }
    $chev = Find-Chevron
    if ($null -eq $chev) { @{ result = 'failed' } | ConvertTo-Json -Compress; exit 0 }
    Invoke-Chevron $chev
    $watch = [System.Diagnostics.Stopwatch]::StartNew()
    while ($watch.ElapsedMilliseconds -lt 2000) {
      Start-Sleep -Milliseconds 150
      if ($null -eq (Get-OpenOverflow)) { @{ result = 'closed' } | ConvertTo-Json -Compress; exit 0 }
    }
    @{ result = 'failed' } | ConvertTo-Json -Compress
    exit 0
  }
  default { Bad "bad -Action '$Action': icon, menuitem or close-overflow" }
}
