param([int]$X, [int]$Y, [string]$AllowPids = '', [string]$Button = 'left', [switch]$MoveOnly)
# A real mouse click at a screen point (physical pixels), made only if the top-level window under the point belongs to one of the
# allowed processes (improvedbroccoli's, or for the tray icon explorer's), so a wrong position can never click another program. The window is
# checked again after the pointer moves, at the pointer's actual position (read back with GetCursorPos, which must be within 1 px of
# the requested point), just before the press. Then the move to the point, the press and the release go to Windows as
# one SendInput call, which no other input can come between: the press can't land anywhere else, even if the mouse is nudged while the
# script runs. -Button is left (the default) or right.
# -MoveOnly: the same guard and the same move and checks, but no button is sent (the caller can then look at what is under the pointer
# before it clicks at the same point).
# Prints one JSON line: {"result":"clicked"|"moved"|"skipped"|"partial","detail":"..."}.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class CK {
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  // INPUT is a 4-byte type followed by a union whose largest member is MOUSEINPUT. MOUSEINPUT holds a pointer, so in a 64-bit process
  // the union is aligned to 8 bytes: it starts at byte 8, and INPUT is 40 bytes (28 in a 32-bit process). Sequential layout gives that.
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public MOUSEINPUT mi; }
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr context);
  // Per-monitor v2 awareness (-4), as Electron's, so the coordinates agree on a secondary monitor with another scale; the older
  // system-aware call is the fallback when that fails (an older Windows, or the process's awareness already set).
  public static void Aware() {
    try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; } catch (EntryPointNotFoundException) { }
    SetProcessDPIAware();
  }
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint flags);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int index);
  [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint count, INPUT[] inputs, int size);
  const uint MOVE = 0x0001, LEFTDOWN = 0x0002, LEFTUP = 0x0004, RIGHTDOWN = 0x0008, RIGHTUP = 0x0010, VIRTUALDESK = 0x4000, ABSOLUTE = 0x8000;
  // A pixel's offset across the virtual desktop on Windows' 0 to 65535 scale. Windows takes a value v back to v * size / 65536,
  // rounded down, so one more than offset * 65536 / size, rounded down, comes back to the same pixel.
  public static int Normalized(int offset, int size) { return (int)Math.Max(0L, Math.Min(65535L, offset * 65536L / size + 1)); }
  // Moves the pointer to (x, y), and presses and releases the button there, in one SendInput call. Returns how many of the three
  // inputs Windows took, and its error code if it didn't take all of them.
  public static uint MoveAndClick(int x, int y, bool right, out int error) {
    INPUT[] inputs = new INPUT[3]; // type 0, the default, is INPUT_MOUSE
    inputs[0].mi.dx = Normalized(x - GetSystemMetrics(76), GetSystemMetrics(78)); // SM_XVIRTUALSCREEN, SM_CXVIRTUALSCREEN
    inputs[0].mi.dy = Normalized(y - GetSystemMetrics(77), GetSystemMetrics(79)); // SM_YVIRTUALSCREEN, SM_CYVIRTUALSCREEN
    inputs[0].mi.dwFlags = MOVE | ABSOLUTE | VIRTUALDESK;
    inputs[1].mi.dwFlags = right ? RIGHTDOWN : LEFTDOWN;
    inputs[2].mi.dwFlags = right ? RIGHTUP : LEFTUP;
    int size = Marshal.SizeOf(typeof(INPUT));
    uint sent = SendInput(3, inputs, size);
    error = sent == 3 ? 0 : Marshal.GetLastWin32Error();
    // A press that Windows took without its release would leave the button held down.
    if (sent == 2) SendInput(1, new INPUT[] { inputs[2] }, size);
    return sent;
  }
}
"@
[CK]::Aware()

function Finish([string]$result, [string]$detail) {
  @{ result = $result; detail = $detail } | ConvertTo-Json -Compress
  exit 0
}

if ($Button -ne 'left' -and $Button -ne 'right') {
  @{ result = 'skipped'; detail = "bad -Button '$Button': left or right" } | ConvertTo-Json -Compress
  exit 2
}
$allowed = @($AllowPids.Split(',') | Where-Object { $_.Trim() -ne '' } | ForEach-Object { [uint32]$_.Trim() })
if ($allowed.Count -eq 0) {
  @{ result = 'skipped'; detail = 'no -AllowPids given' } | ConvertTo-Json -Compress
  exit 2
}
$right = ($Button -eq 'right')

# Why the window under the point (x, y) may not be clicked, or '' if it may.
function Refusal([int]$x, [int]$y) {
  $p = New-Object CK+POINT
  $p.X = $x
  $p.Y = $y
  $under = [CK]::WindowFromPoint($p)
  if ($under -eq [IntPtr]::Zero) { return 'there is no window there' }
  $h = [CK]::GetAncestor($under, 2) # GA_ROOT
  if ($h -eq [IntPtr]::Zero) { return 'there is no root window there' }
  $owner = [uint32]0
  [void][CK]::GetWindowThreadProcessId($h, [ref]$owner)
  if ($allowed -notcontains $owner) {
    $sb = New-Object System.Text.StringBuilder 256
    [void][CK]::GetWindowText($h, $sb, 256)
    return "the window there belongs to process $owner ('$($sb.ToString())')"
  }
  return ''
}

$r1 = Refusal $X $Y
if ($r1 -ne '') { Finish 'skipped' $r1 }
[void][CK]::SetCursorPos($X, $Y)
Start-Sleep -Milliseconds 150
# Where the pointer really is: SetCursorPos can be clamped (ClipCursor) or land elsewhere on a monitor with another scale.
$actual = New-Object CK+POINT
if (-not [CK]::GetCursorPos([ref]$actual)) { Finish 'skipped' 'could not read where the pointer is' }
if ([Math]::Abs($actual.X - $X) -gt 1 -or [Math]::Abs($actual.Y - $Y) -gt 1) {
  Finish 'skipped' "the pointer is at $($actual.X),$($actual.Y), not at $X,$Y"
}
$r2 = Refusal $actual.X $actual.Y
if ($r2 -ne '') { Finish 'skipped' "after moving the pointer: $r2" }
if ($MoveOnly) { Finish 'moved' "the pointer is at $($actual.X),$($actual.Y); no button was sent" }
$err = 0
$sent = [CK]::MoveAndClick($X, $Y, $right, [ref]$err)
if ($sent -eq 0) { Finish 'skipped' "Windows took none of the move, press and release (error $err)" }
if ($sent -ne 3) { Finish 'partial' "Windows took $sent of the move, press and release (error $err)" }
$at = New-Object CK+POINT
[void][CK]::GetCursorPos([ref]$at)
Finish 'clicked' "$Button button; the pointer is now at $($at.X),$($at.Y)"
