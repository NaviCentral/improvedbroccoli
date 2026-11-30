param([string]$AllowPids = '', [string]$Keys = '', [string]$GoFile = '', [int]$GoWaitMs = 15000)
# Presses a key chord (for example ctrl+alt+shift+k), but only if the foreground window belongs to one of the allowed processes
# (improvedbroccoli's), so the keys can never reach another program. The modifiers down, the key down, the key up and the modifiers up (in
# reverse) go to Windows as one SendInput call, which no other input can come between. Keys: ctrl, alt, shift, a to z, enter, escape,
# down, up; exactly one key besides the modifiers.
# The C# is compiled and the inputs are built first. With -GoFile <path>, the script then waits (polling every 20 ms, at most
# -GoWaitMs, default 15000) until that file exists, and only then looks at the foreground window and presses, so a caller can start the
# script early and release the press at the moment it wants.
# Prints one JSON line: {"result":"pressed"|"skipped"|"partial","foregroundPid":n,"title":".."}, with "waitedMs":n added when
# -GoFile is given. "partial" is when Windows took only some of the inputs; every key of the chord is then released again. When the
# go file never appears: {"result":"skipped","foregroundPid":0,"title":"","detail":"no go file","waitedMs":n}, and nothing is pressed.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class CH {
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  // INPUT is a 4-byte type followed by a union whose largest member is MOUSEINPUT: in a 64-bit process the union starts at byte 8 and
  // INPUT is 40 bytes. Both members are listed so that the size is right.
  [StructLayout(LayoutKind.Explicit)] public struct INPUT {
    [FieldOffset(0)] public uint type;
    [FieldOffset(8)] public MOUSEINPUT mi;
    [FieldOffset(8)] public KEYBDINPUT ki;
  }
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint MapVirtualKey(uint code, uint mapType);
  [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint count, INPUT[] inputs, int size);
  const uint KEYEVENTF_EXTENDEDKEY = 0x0001, KEYEVENTF_KEYUP = 0x0002;
  static INPUT Key(ushort vk, bool up, bool extended) {
    INPUT i = new INPUT();
    i.type = 1; // INPUT_KEYBOARD
    i.ki.wVk = vk;
    i.ki.wScan = (ushort)MapVirtualKey(vk, 0);
    i.ki.dwFlags = (up ? KEYEVENTF_KEYUP : 0u) | (extended ? KEYEVENTF_EXTENDEDKEY : 0u);
    return i;
  }
  public static int InputSize() { return Marshal.SizeOf(typeof(INPUT)); }
  // A chord with every input built beforehand, so that nothing is left to compile or build between the foreground check and the send.
  public class Chord {
    public int Expected;
    INPUT[] inputs;
    INPUT[] ups;
    public Chord(ushort[] modifiers, ushort vk, bool extended) {
      Expected = modifiers.Length * 2 + 2;
      inputs = new INPUT[Expected];
      int k = 0;
      for (int m = 0; m < modifiers.Length; m++) inputs[k++] = Key(modifiers[m], false, false);
      inputs[k++] = Key(vk, false, extended);
      inputs[k++] = Key(vk, true, extended);
      for (int m = modifiers.Length - 1; m >= 0; m--) inputs[k++] = Key(modifiers[m], true, false);
      ups = new INPUT[modifiers.Length + 1];
      int u = 0;
      ups[u++] = Key(vk, true, extended);
      for (int m = modifiers.Length - 1; m >= 0; m--) ups[u++] = Key(modifiers[m], true, false);
    }
    // modifiers down in the given order, the key down and up, the modifiers up in reverse. Returns how many inputs Windows took
    // (Expected when all); after a partial take, releases every key of the chord.
    public uint Send(out int error) {
      int size = Marshal.SizeOf(typeof(INPUT));
      uint sent = SendInput((uint)Expected, inputs, size);
      error = sent == (uint)Expected ? 0 : Marshal.GetLastWin32Error();
      if (sent != (uint)Expected) SendInput((uint)ups.Length, ups, size);
      return sent;
    }
  }
  public static Chord Build(ushort[] modifiers, ushort vk, bool extended) { return new Chord(modifiers, vk, extended); }
  // The foreground window's owner process and title (0 and "" if none).
  public static uint Foreground(out string title) {
    IntPtr h = GetForegroundWindow();
    uint owner = 0;
    if (h != IntPtr.Zero) GetWindowThreadProcessId(h, out owner);
    StringBuilder sb = new StringBuilder(256);
    if (h != IntPtr.Zero) GetWindowText(h, sb, 256);
    title = sb.ToString();
    return owner;
  }
  // Makes the runtime prepare the calls the press will make (an empty SendInput is refused by Windows and sends nothing), so the first
  // real call after the foreground check isn't the one that pays for it.
  public static void Warm(Chord c) {
    string t;
    Foreground(out t);
    SendInput(0, new INPUT[0], Marshal.SizeOf(typeof(INPUT)));
  }
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr context);
  // Per-monitor v2 awareness (-4), as Electron's; the older system-aware call is the fallback when that fails.
  public static void Aware() {
    try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; } catch (EntryPointNotFoundException) { }
    SetProcessDPIAware();
  }
}
"@
[CH]::Aware()

function Bad([string]$why) {
  @{ result = 'skipped'; foregroundPid = 0; title = ''; error = $why } | ConvertTo-Json -Compress
  exit 2
}

if ([CH]::InputSize() -ne 40) { Bad 'needs 64-bit Windows PowerShell (INPUT is not 40 bytes)' }
$allowed = @($AllowPids.Split(',') | Where-Object { $_.Trim() -ne '' } | ForEach-Object { [uint32]$_.Trim() })
if ($allowed.Count -eq 0) { Bad 'no -AllowPids given' }

# Parse the chord before looking at the window.
$modifiers = New-Object 'System.Collections.Generic.List[uint16]'
$vk = $null
$extended = $false
foreach ($part in ($Keys.ToLowerInvariant().Split('+') | ForEach-Object { $_.Trim() })) {
  switch -Regex ($part) {
    '^ctrl$' { if (-not $modifiers.Contains(0x11)) { $modifiers.Add(0x11) }; continue }
    '^alt$' { if (-not $modifiers.Contains(0x12)) { $modifiers.Add(0x12) }; continue }
    '^shift$' { if (-not $modifiers.Contains(0x10)) { $modifiers.Add(0x10) }; continue }
    default {
      if ($null -ne $vk) { Bad "more than one key besides the modifiers in '$Keys'" }
      if ($part -match '^[a-z]$') { $vk = [uint16][char]$part.ToUpperInvariant() }
      elseif ($part -eq 'enter') { $vk = [uint16]0x0D }
      elseif ($part -eq 'escape') { $vk = [uint16]0x1B }
      elseif ($part -eq 'down') { $vk = [uint16]0x28; $extended = $true }
      elseif ($part -eq 'up') { $vk = [uint16]0x26; $extended = $true }
      else { Bad "unsupported key '$part'" }
    }
  }
}
if ($null -eq $vk) { Bad "no key in '$Keys'" }

# Everything the press needs is built (and the calls it makes are warmed up) before the window is looked at, so that between the
# foreground check and the send there is nothing left to compile or build.
$chord = [CH]::Build($modifiers.ToArray(), [uint16]$vk, $extended)
[CH]::Warm($chord)

# With -GoFile, wait (polling every 20 ms) for the caller to create the file, so the press lands at a moment the caller chooses.
$waited = 0
if ($GoFile -ne '') {
  $watch = [System.Diagnostics.Stopwatch]::StartNew()
  while (-not [System.IO.File]::Exists($GoFile)) {
    if ($watch.ElapsedMilliseconds -ge $GoWaitMs) {
      @{ result = 'skipped'; foregroundPid = 0; title = ''; detail = 'no go file'; waitedMs = [int]$watch.ElapsedMilliseconds } | ConvertTo-Json -Compress
      exit 0
    }
    Start-Sleep -Milliseconds 20
  }
  $waited = [int]$watch.ElapsedMilliseconds
}

# Presses only if the foreground window is the app's. The check and the send are as close together as they can be.
$title = ''
$owner = [CH]::Foreground([ref]$title)
if ($owner -eq 0 -or ($allowed -notcontains $owner)) {
  $row = @{ result = 'skipped'; foregroundPid = [int]$owner; title = $title }
  if ($GoFile -ne '') { $row.waitedMs = $waited }
  $row | ConvertTo-Json -Compress
  exit 0
}
$err = 0
$sent = $chord.Send([ref]$err)
if ($sent -eq $chord.Expected) {
  $row = @{ result = 'pressed'; foregroundPid = [int]$owner; title = $title }
} else {
  $row = @{ result = 'partial'; foregroundPid = [int]$owner; title = $title; detail = "Windows took $sent of $($chord.Expected) inputs (error $err)" }
}
if ($GoFile -ne '') { $row.waitedMs = $waited }
$row | ConvertTo-Json -Compress
exit 0
