param([int]$ProcId, [string]$TitleIncludes = '')
# Finds improvedbroccoli's native message box: the top-most visible top-level window of class #32770 owned by the process (and, with
# -TitleIncludes, whose title contains that text). Electron's dialog.showMessageBox on Windows makes a message box or a task dialog.
# A message box's buttons are `Button` child windows; a task dialog hosts its buttons and texts in a DirectUIHWND, which only UI
# Automation sees. Both are handled: the Button children first, and when there are none, the UI Automation Buttons.
# Reads only; never clicks. Button text has its '&' removed; x and y are the button's centre in physical pixels.
# Prints one JSON line:
#   {"found":true,"title":"..","text":"<the dialog's texts joined by \n>","buttons":[{"text":"..","x":n,"y":n}]}  or  {"found":false}
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public class DLG {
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
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr parent, EnumProc p, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  public class Child { public string Class; public string Text; public bool Visible; public int L, T, R, B; }
  public static string ClassOf(IntPtr h) { var s = new StringBuilder(256); GetClassName(h, s, 256); return s.ToString(); }
  public static string TextOf(IntPtr h) { var s = new StringBuilder(2048); GetWindowText(h, s, 2048); return s.ToString(); }
  // The top-most visible top-level #32770 window of the process whose title contains `titlePart` (EnumWindows runs top of the z-order first).
  public static long Find(uint pid, string titlePart) {
    long found = 0;
    EnumWindows((h, l) => {
      uint p; GetWindowThreadProcessId(h, out p);
      if (p != pid || !IsWindowVisible(h)) return true;
      if (ClassOf(h) != "#32770") return true;
      if (titlePart.Length > 0 && TextOf(h).IndexOf(titlePart, StringComparison.OrdinalIgnoreCase) < 0) return true;
      found = h.ToInt64();
      return false;
    }, IntPtr.Zero);
    return found;
  }
  public static List<Child> Children(long dialog) {
    var list = new List<Child>();
    EnumChildWindows(new IntPtr(dialog), (h, l) => {
      var c = new Child(); c.Class = ClassOf(h); c.Text = TextOf(h); c.Visible = IsWindowVisible(h);
      RECT r; GetWindowRect(h, out r); c.L = r.L; c.T = r.T; c.R = r.R; c.B = r.B;
      list.Add(c);
      return true;
    }, IntPtr.Zero);
    return list;
  }
}
"@
[DLG]::Aware()
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes

if ($ProcId -le 0) {
  @{ found = $false; error = 'bad arguments: -ProcId N [-TitleIncludes text]' } | ConvertTo-Json -Compress
  exit 2
}

$hwnd = [DLG]::Find([uint32]$ProcId, $TitleIncludes)
if ($hwnd -eq 0) {
  @{ found = $false } | ConvertTo-Json -Compress
  exit 0
}
$title = [DLG]::TextOf([IntPtr]$hwnd)

$texts = @()
$buttons = @()
foreach ($c in [DLG]::Children($hwnd)) {
  if (-not $c.Visible) { continue }
  if ($c.Class -eq 'Static' -and $c.Text.Trim() -ne '') { $texts += $c.Text }
  if ($c.Class -eq 'Button' -and $c.R -gt $c.L -and $c.B -gt $c.T) {
    $buttons += @{ text = ($c.Text -replace '&', '').Trim(); x = [int](($c.L + $c.R) / 2); y = [int](($c.T + $c.B) / 2) }
  }
}

# A task dialog: its texts and buttons are UI Automation elements of the DirectUIHWND.
if ($buttons.Count -eq 0 -or $texts.Count -eq 0) {
  try {
    $A = [System.Windows.Automation.AutomationElement]
    $T = [System.Windows.Automation.TreeScope]
    $CT = [System.Windows.Automation.ControlType]
    $root = $A::FromHandle([IntPtr]$hwnd)
    if ($buttons.Count -eq 0) {
      $found = $root.FindAll($T::Descendants, (New-Object System.Windows.Automation.PropertyCondition($A::ControlTypeProperty, $CT::Button)))
      foreach ($e in $found) {
        $r = $e.Current.BoundingRectangle
        if ($e.Current.IsOffscreen -or $r.IsEmpty -or $r.Width -le 0 -or $r.Height -le 0) { continue }
        $name = ($e.Current.Name -replace '&', '').Trim()
        if ($name -eq '') { continue }
        # The title bar's own caption buttons are not the dialog's buttons.
        if (@('Close', 'Minimize', 'Maximize') -contains $e.Current.AutomationId) { continue }
        $buttons += @{ text = $name; x = [int]($r.X + $r.Width / 2); y = [int]($r.Y + $r.Height / 2) }
      }
    }
    if ($texts.Count -eq 0) {
      $found = $root.FindAll($T::Descendants, (New-Object System.Windows.Automation.PropertyCondition($A::ControlTypeProperty, $CT::Text)))
      foreach ($e in $found) {
        $n = $e.Current.Name
        if ($n.Trim() -ne '' -and $n -ne $title) { $texts += $n }
      }
    }
  } catch {
    # UI Automation could not read the dialog (it may be closing): report what the window calls gave.
  }
}

@{ found = $true; title = $title; text = ($texts -join "`n"); buttons = [object[]]$buttons } | ConvertTo-Json -Compress -Depth 4
exit 0
