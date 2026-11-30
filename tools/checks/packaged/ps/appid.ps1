param([int]$ProcId)
# Reads back the app user model ID of a running process from the shell's application resolver (undocumented COM, the same one the
# taskbar uses): the ID of the process's main window and of the process itself. improvedbroccoli sets one explicitly, so both should be
# com.improvedbroccoli.app with explicit true. Reads only.
# Prints one JSON line: {"window":"<id or error>","process":"<id or error>","windowExplicit":bool,"processExplicit":bool}.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
[ComImport, Guid("DE25675A-72DE-44b4-9373-05170450C140"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IAppResolver8 {
  [PreserveSig] int GetAppIDForShortcut(IntPtr psi, out IntPtr id);
  [PreserveSig] int GetAppIDForShortcutObject(IntPtr psl, IntPtr psi, out IntPtr id);
  [PreserveSig] int GetAppIDForWindow(IntPtr hwnd, out IntPtr id, out bool pinningPrevented, out bool explicitId, out bool embeddedShortcutValid);
  [PreserveSig] int GetAppIDForProcess(uint pid, out IntPtr id, out bool pinningPrevented, out bool explicitId, out bool embeddedShortcutValid);
}
public static class AppId {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr context);
  // Per-monitor v2 awareness (-4), as Electron's; the older system-aware call is the fallback when that fails.
  public static void Aware() {
    try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; } catch (EntryPointNotFoundException) { }
    SetProcessDPIAware();
  }
  static IAppResolver8 Resolver() {
    Type t = Type.GetTypeFromCLSID(new Guid("660B90C8-73A9-4B58-8CAE-355B7F55341B"));
    return (IAppResolver8)Activator.CreateInstance(t);
  }
  // The ID, or "error: ..." if the resolver gave none.
  static string Read(int hr, IntPtr id) {
    if (hr != 0) return "error: hr=0x" + hr.ToString("X8");
    if (id == IntPtr.Zero) return "error: no id";
    string v = Marshal.PtrToStringUni(id);
    Marshal.FreeCoTaskMem(id);
    return v;
  }
  public static string ForWindow(IntPtr hwnd, out bool isExplicit) {
    isExplicit = false;
    try {
      IAppResolver8 r = Resolver();
      IntPtr id; bool prevented, ex, shortcut;
      int hr = r.GetAppIDForWindow(hwnd, out id, out prevented, out ex, out shortcut);
      string s = Read(hr, id);
      isExplicit = hr == 0 && ex;
      return s;
    } catch (Exception e) { return "error: " + e.GetType().Name + ": " + e.Message; }
  }
  public static string ForProcess(uint pid, out bool isExplicit) {
    isExplicit = false;
    try {
      IAppResolver8 r = Resolver();
      IntPtr id; bool prevented, ex, shortcut;
      int hr = r.GetAppIDForProcess(pid, out id, out prevented, out ex, out shortcut);
      string s = Read(hr, id);
      isExplicit = hr == 0 && ex;
      return s;
    } catch (Exception e) { return "error: " + e.GetType().Name + ": " + e.Message; }
  }
}
"@
[AppId]::Aware()

if ($ProcId -le 0) {
  @{ window = 'error: bad arguments: -ProcId N'; process = 'error: bad arguments: -ProcId N'; windowExplicit = $false; processExplicit = $false } | ConvertTo-Json -Compress
  exit 2
}

$proc = Get-Process -Id $ProcId -ErrorAction SilentlyContinue
$winExplicit = $false
if ($null -eq $proc) {
  $win = 'error: no process with that id'
} elseif ($proc.MainWindowHandle -eq [IntPtr]::Zero) {
  $win = 'error: the process has no main window'
} else {
  $win = [AppId]::ForWindow($proc.MainWindowHandle, [ref]$winExplicit)
}
$procExplicit = $false
$procId2 = [AppId]::ForProcess([uint32]$ProcId, [ref]$procExplicit)
@{ window = $win; process = $procId2; windowExplicit = [bool]$winExplicit; processExplicit = [bool]$procExplicit } | ConvertTo-Json -Compress
exit 0
