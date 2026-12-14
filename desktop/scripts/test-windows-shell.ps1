param(
  [Parameter(Mandatory = $true)][string]$MainExecutable,
  [Parameter(Mandatory = $true)][string]$FixtureDir,
  [Parameter(Mandatory = $true)][string]$ReportPath
)
$ErrorActionPreference = 'Stop'
if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT -or $PSVersionTable.PSVersion.Major -lt 7) { throw 'This Explorer smoke requires PowerShell 7 on Windows.' }
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:GITHUB_RUN_ID -notmatch '^\d+$') { throw 'Refusing Explorer automation outside an ephemeral GitHub-hosted Windows runner.' }
$runnerTemp = [IO.Path]::GetFullPath($env:RUNNER_TEMP).TrimEnd('\')
$MainExecutable = [IO.Path]::GetFullPath($MainExecutable)
$FixtureDir = [IO.Path]::GetFullPath($FixtureDir).TrimEnd('\')
$ReportPath = [IO.Path]::GetFullPath($ReportPath)
function Assert-PrivatePath([string]$Path) {
  if (-not $Path.StartsWith($runnerTemp + '\', [StringComparison]::OrdinalIgnoreCase) -or $Path -match '["\r\n]') { throw 'Expected a private RUNNER_TEMP child path.' }
  $current = $Path
  while ($current.Length -ge $runnerTemp.Length) {
    if ((Test-Path -LiteralPath $current) -and ((Get-Item -LiteralPath $current).Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Refusing reparse points in a private test path.' }
    $parent = [IO.Path]::GetDirectoryName($current)
    if (-not $parent -or $parent -eq $current) { break }
    $current = $parent
  }
}
Assert-PrivatePath $MainExecutable
Assert-PrivatePath $FixtureDir
if ([IO.Path]::GetFileName($MainExecutable) -ne 'quick-transfer-desktop.exe' -or -not (Test-Path -LiteralPath $MainExecutable -PathType Leaf)) { throw 'Expected the installed private Quick Transfer executable.' }
$installDirectory = [IO.Path]::GetDirectoryName($MainExecutable)
if ($FixtureDir -eq $installDirectory -or $FixtureDir.StartsWith($installDirectory + '\', [StringComparison]::OrdinalIgnoreCase) -or $MainExecutable.StartsWith($FixtureDir + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Fixture directory must be separate from the installed application.' }
if ($ReportPath.StartsWith($FixtureDir + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Report must be outside the disposable fixture directory.' }
if (@(Get-Process -Name 'quick-transfer-desktop' -ErrorAction SilentlyContinue).Count) { throw 'Explorer cold start requires no preexisting Quick Transfer process.' }
$base = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser, [Microsoft.Win32.RegistryView]::Registry64)
try {
  $key = $base.OpenSubKey('Software\Classes\CLSID\{B9D45E8C-E983-4DBA-A07E-786DEACF401F}')
  if ($null -eq $key) { throw 'The parent installation smoke must install/register the private app first.' }
  try { if ($key.GetValue('AppPath') -ne $MainExecutable) { throw 'Shell registration belongs to a different application path.' } } finally { $key.Dispose() }
} finally { $base.Dispose() }
if ((Test-Path -LiteralPath $FixtureDir) -and @(Get-ChildItem -LiteralPath $FixtureDir -Force).Count) { throw 'Fixture directory must be new or empty; existing files are never replaced.' }
[IO.Directory]::CreateDirectory($FixtureDir) | Out-Null
$token = [guid]::NewGuid().ToString('N')
$fixtures = @()
foreach ($round in @('cold','warm')) {
  foreach ($kind in @('中文','空文件')) {
    $name = "$round-$kind-$token.txt"
    $path = Join-Path $FixtureDir $name
    $bytes = [byte[]]::new(0)
    if ($kind -ne '空文件') { $bytes = [Text.Encoding]::UTF8.GetBytes("Quick Transfer synthetic Explorer $round fixture.") }
    [IO.File]::WriteAllBytes($path, $bytes)
    $fixtures += [ordered]@{ round = $round; name = $name; path = $path; bytes = $bytes.Length; sha256 = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant() }
  }
}
$workRoot = Join-Path $runnerTemp ('quick-transfer-shell-driver-' + [guid]::NewGuid().ToString('N'))
[IO.Directory]::CreateDirectory($workRoot) | Out-Null
$driverPath = Join-Path $workRoot 'explorer-driver.ps1'
$configPath = Join-Path $workRoot 'config.json'
$statePath = Join-Path $workRoot 'state.json'
$workerReport = Join-Path $workRoot 'result.json'
$recoverReport = Join-Path $workRoot 'recovery.json'
$configuration = [ordered]@{ mainExecutable = $MainExecutable; fixtureDir = $FixtureDir; fixtures = $fixtures; statePath = $statePath; reportPath = $workerReport; recoveryPath = $recoverReport; startedUtcTicks = [DateTime]::UtcNow.Ticks }
# PS5.1 reads non-ASCII source/config correctly only with a UTF-8 BOM.
$utf8Bom = [Text.UTF8Encoding]::new($true)
[IO.File]::WriteAllText($configPath, ($configuration | ConvertTo-Json -Depth 8), $utf8Bom)
$driver = @'
param([string]$ConfigPath, [ValidateSet('Run','Recover')][string]$Mode = 'Run')
$ErrorActionPreference = 'Stop'
$c = Get-Content -LiteralPath $ConfigPath -Raw | ConvertFrom-Json
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class ShellSmokeNative {
  public delegate bool EnumProc(IntPtr window, IntPtr argument);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr window, uint flags);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr window, uint command);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr window);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] public static extern bool IsChild(IntPtr parent, IntPtr child);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr window, int command);
  [DllImport("user32.dll", SetLastError=true)] public static extern bool PostMessage(IntPtr window, uint message, IntPtr wparam, IntPtr lparam);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT point);
  [DllImport("user32.dll", SetLastError=true)] static extern bool GetMenuBarInfo(IntPtr window, int objectId, int item, ref MENUBARINFO info);
  [DllImport("user32.dll")] static extern int GetMenuItemCount(IntPtr menu);
  [DllImport("user32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)] static extern bool GetMenuItemInfoW(IntPtr menu, uint item, bool byPosition, ref MENUITEMINFO info);
  [DllImport("user32.dll", SetLastError=true)] static extern bool GetMenuItemRect(IntPtr window, IntPtr menu, uint item, out RECT rect);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc callback, IntPtr argument);
  [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint thread, ref GUIINFO info);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr window, System.Text.StringBuilder name, int count);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr window, System.Text.StringBuilder text, int length);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int left, top, right, bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int x, y; }
  [StructLayout(LayoutKind.Sequential)] struct MENUBARINFO { public uint size; public RECT rect; public IntPtr menu, submenu; public uint flags; }
  [StructLayout(LayoutKind.Sequential)] struct MENUITEMINFO { public uint size, mask, type, state, id; public IntPtr submenu, checkedBitmap, uncheckedBitmap; public UIntPtr data; public IntPtr text; public uint textLength; public IntPtr bitmap; }
  public class PopupItem { public long menu; public uint index, state, type; public string text; public bool rectangleAvailable; public RECT rect; }
  [StructLayout(LayoutKind.Sequential)] struct GUIINFO { public uint size, flags; public IntPtr active, focus, capture, menuOwner, moveSize, caret; public RECT rect; }
  [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int x, y; public uint data, flags, time; public UIntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort key, scan; public uint flags, time; public UIntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] struct HARDWAREINPUT { public uint message; public ushort low, high; }
  [StructLayout(LayoutKind.Explicit)] struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mouse; [FieldOffset(0)] public KEYBDINPUT keyboard; [FieldOffset(0)] public HARDWAREINPUT hardware; }
  [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public INPUTUNION value; }
  [DllImport("user32.dll", SetLastError=true)] static extern uint SendInput(uint count, INPUT[] input, int size);
  public static IntPtr[] Windows() { var result = new List<IntPtr>(); EnumWindows(delegate(IntPtr w, IntPtr p) { result.Add(w); return true; }, IntPtr.Zero); return result.ToArray(); }
  public static uint ProcessId(IntPtr window) { uint process; GetWindowThreadProcessId(window, out process); return process; }
  public static uint ThreadId(IntPtr window) { uint process; return GetWindowThreadProcessId(window, out process); }
  public static string WindowClass(IntPtr window) { var text = new System.Text.StringBuilder(128); GetClassName(window, text, text.Capacity); return text.ToString(); }
  public static IntPtr MenuOwner(IntPtr window) { GUIINFO info = new GUIINFO(); info.size = (uint)Marshal.SizeOf(typeof(GUIINFO)); return GetGUIThreadInfo(ThreadId(window), ref info) ? info.menuOwner : IntPtr.Zero; }
  public static uint MenuFlags(IntPtr window) { GUIINFO info = new GUIINFO(); info.size = (uint)Marshal.SizeOf(typeof(GUIINFO)); return GetGUIThreadInfo(ThreadId(window), ref info) ? info.flags : 0; }
  public static bool Under(IntPtr window, IntPtr owner) { return window == owner || IsChild(owner, window); }
  public static bool OwnMenu(IntPtr window, IntPtr owner, bool newlyVisible) {
    uint ownerProcess, menuProcess;
    GetWindowThreadProcessId(owner, out ownerProcess);
    uint menuThread = GetWindowThreadProcessId(window, out menuProcess);
    if (ownerProcess != menuProcess) return false;
    IntPtr cursor = window;
    for (int i = 0; i < 16 && cursor != IntPtr.Zero; i++, cursor = GetWindow(cursor, 4)) { if (Under(cursor, owner)) return true; }
    if (!newlyVisible || WindowClass(window) != "#32768") return false;
    GUIINFO info = new GUIINFO(); info.size = (uint)Marshal.SizeOf(typeof(GUIINFO));
    // The frame and folder-view popup need not run on the same GUI thread.
    // The popup's actual GUI thread must itself report this window's menu owner.
    return GetGUIThreadInfo(menuThread, ref info) && (info.flags & 4) != 0 && Under(info.menuOwner, owner);
  }
  public static bool ShiftF10() {
    INPUT[] input = new INPUT[4];
    ushort[] keys = { 0x10, 0x79, 0x79, 0x10 };
    for (int i = 0; i < input.Length; i++) { input[i].type = 1; input[i].value.keyboard.key = keys[i]; input[i].value.keyboard.flags = i >= 2 ? 2u : 0u; }
    return SendInput(4, input, Marshal.SizeOf(typeof(INPUT))) == 4;
  }
  public static bool RightClick(IntPtr owner, int x, int y) {
    if (!Under(GetForegroundWindow(), owner)) return false;
    POINT point = new POINT(); point.x = x; point.y = y;
    if (!Under(WindowFromPoint(point), owner) || !SetCursorPos(x, y)) return false;
    if (!Under(GetForegroundWindow(), owner) || !Under(WindowFromPoint(point), owner)) return false;
    INPUT[] input = new INPUT[2];
    input[0].type = 0; input[0].value.mouse.flags = 0x0008;
    input[1].type = 0; input[1].value.mouse.flags = 0x0010;
    return SendInput(2, input, Marshal.SizeOf(typeof(INPUT))) == 2;
  }
  public static void CancelOwnMenu(IntPtr owner) {
    uint ownProcess = ProcessId(owner);
    foreach (IntPtr window in Windows()) {
      if (ProcessId(window) != ownProcess) continue;
      IntPtr menuOwner = MenuOwner(window);
      if (menuOwner != IntPtr.Zero && Under(menuOwner, owner)) PostMessage(menuOwner, 0x001F, IntPtr.Zero, IntPtr.Zero);
    }
    PostMessage(owner, 0x001F, IntPtr.Zero, IntPtr.Zero);
  }
  // Only read the HMENU attached to this actual, already-visible classic popup.
  // OBJID_CLIENT is the documented popup-menu object for GetMenuBarInfo.
  public static PopupItem[] PopupItems(IntPtr window) {
    var result = new List<PopupItem>();
    if (!IsWindowVisible(window) || WindowClass(window) != "#32768") return result.ToArray();
    MENUBARINFO bar = new MENUBARINFO(); bar.size = (uint)Marshal.SizeOf(typeof(MENUBARINFO));
    if (!GetMenuBarInfo(window, -4, 0, ref bar) || bar.menu == IntPtr.Zero) return result.ToArray();
    int count = GetMenuItemCount(bar.menu);
    if (count < 0 || count > 128) return result.ToArray();
    for (uint i = 0; i < count; i++) {
      MENUITEMINFO info = new MENUITEMINFO(); info.size = (uint)Marshal.SizeOf(typeof(MENUITEMINFO)); info.mask = 0x141;
      if (!GetMenuItemInfoW(bar.menu, i, true, ref info) || info.textLength > 512) continue;
      string text = String.Empty;
      if (info.textLength != 0) {
        IntPtr buffer = Marshal.AllocHGlobal(checked(((int)info.textLength + 1) * 2));
        try {
          info.text = buffer; info.textLength++;
          if (GetMenuItemInfoW(bar.menu, i, true, ref info)) text = Marshal.PtrToStringUni(buffer, (int)info.textLength);
        } finally { Marshal.FreeHGlobal(buffer); }
      }
      RECT rect;
      bool rectangleAvailable = GetMenuItemRect(IntPtr.Zero, bar.menu, i, out rect);
      result.Add(new PopupItem { menu = bar.menu.ToInt64(), index = i, state = info.state, type = info.type, text = text, rectangleAvailable = rectangleAvailable, rect = rect });
    }
    return result.ToArray();
  }
  static string MenuText(string text) { return (text ?? String.Empty).Replace("&", String.Empty).Split('\t')[0].Trim(); }
  public static bool ClickPopupItem(IntPtr owner, IntPtr window, long menu, uint index, string expectedText, bool newlyVisible) {
    if (!OwnMenu(window, owner, newlyVisible) || !IsWindowVisible(window) || WindowClass(window) != "#32768") return false;
    PopupItem chosen = null;
    foreach (PopupItem item in PopupItems(window)) { if (item.menu == menu && item.index == index && MenuText(item.text) == expectedText) chosen = item; }
    if (chosen == null || !chosen.rectangleAvailable || (chosen.state & 3) != 0 || (chosen.type & 0x800) != 0) return false;
    RECT rect = chosen.rect;
    if (rect.right <= rect.left || rect.bottom <= rect.top) return false;
    POINT point = new POINT(); point.x = rect.left + (rect.right - rect.left) / 2; point.y = rect.top + (rect.bottom - rect.top) / 2;
    if (!Under(GetForegroundWindow(), owner) && !Under(GetForegroundWindow(), window)) return false;
    if (!Under(WindowFromPoint(point), window) || !SetCursorPos(point.x, point.y)) return false;
    if (!OwnMenu(window, owner, newlyVisible) || !Under(WindowFromPoint(point), window)) return false;
    if (!Under(GetForegroundWindow(), owner) && !Under(GetForegroundWindow(), window)) return false;
    INPUT[] input = new INPUT[2];
    input[0].type = 0; input[0].value.mouse.flags = 0x0002;
    input[1].type = 0; input[1].value.mouse.flags = 0x0004;
    return SendInput(2, input, Marshal.SizeOf(typeof(INPUT))) == 2;
  }
}
"@
$shell = New-Object -ComObject Shell.Application
$state = [ordered]@{ explorer = $null; applications = @() }
if (Test-Path -LiteralPath $c.statePath) { $saved = Get-Content -LiteralPath $c.statePath -Raw | ConvertFrom-Json; $state.explorer = $saved.explorer; $state.applications = @($saved.applications) }
$report = [ordered]@{ status = 'running'; stage = 'starting'; cold = $null; warm = $null; menuDiagnostics = @(); explorerCleanup = @(); queueClearedByUI = $false; ownAppStopped = $false; ownExplorerClosed = $false; menuInvokedThroughUI = $false; directSendArgumentsUsed = $false; directExplorerCommandUsed = $false; singleShellProcessLaunchObserved = $false; errors = @() }
function Save-State { [IO.File]::WriteAllText($c.statePath, ($state | ConvertTo-Json -Depth 8), [Text.UTF8Encoding]::new($true)) }
function Blocked([string]$Reason) { throw ('UNVERIFIED: ' + $Reason) }
function Canonical([string]$Path) { return [IO.Path]::GetFullPath($Path).TrimEnd('\') }
function Own-Explorer {
  if ($null -eq $state.explorer) { return $null }
  if (-not [ShellSmokeNative]::IsWindow([IntPtr][long]$state.explorer.hwnd)) { return $null }
  $process = Get-Process -Id $state.explorer.id -ErrorAction SilentlyContinue
  if ($null -eq $process) { return $null }
  if ($process.MainModule.FileName -ne (Join-Path $env:WINDIR 'explorer.exe') -or $process.StartTime.ToUniversalTime().Ticks -ne $state.explorer.startedUtcTicks -or [ShellSmokeNative]::ProcessId([IntPtr][long]$state.explorer.hwnd) -ne $process.Id) { throw 'Own Explorer process/window identity changed.' }
  foreach ($window in $shell.Windows()) {
    try {
      if ([long]$window.HWND -eq [long]$state.explorer.hwnd -and (Canonical ([Uri]$window.LocationURL).LocalPath) -eq (Canonical $c.fixtureDir) -and [IO.Path]::GetFileName($window.FullName) -eq 'explorer.exe') { return $window }
    } catch { }
  }
  return $null
}
function Own-App([long]$Id, [long]$StartTicks) {
  $process = Get-Process -Id $Id -ErrorAction SilentlyContinue
  if ($null -eq $process) { return $null }
  if ($process.MainModule.FileName -ne $c.mainExecutable -or $process.StartTime.ToUniversalTime().Ticks -ne $StartTicks -or $process.SessionId -ne [Diagnostics.Process]::GetCurrentProcess().SessionId) { throw 'Own app PID/path/start/session identity changed.' }
  return $process
}
function App-Root($Application) {
  $process = Own-App $Application.id $Application.startedUtcTicks
  if ($null -eq $process) { throw 'Own app exited.' }
  $handle = [IntPtr][long]$Application.hwnd
  if (-not [ShellSmokeNative]::IsWindow($handle) -or [ShellSmokeNative]::ProcessId($handle) -ne $process.Id) { throw 'Own app HWND identity changed.' }
  return [System.Windows.Automation.AutomationElement]::FromHandle($handle)
}
function Buttons($Application) {
  $root = App-Root $Application
  $condition = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)
  return $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condition)
}
function Queue-Names($Application) {
  $result = @()
  foreach ($button in (Buttons $Application)) { if ($button.Current.Name.StartsWith('移除 ')) { $result += $button.Current.Name.Substring(3) } }
  return $result
}
function Invoke-Element($Element) {
  [object]$pattern = $null
  if (-not $Element.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) { Blocked 'The actual control has no UIA InvokePattern.' }
  ([System.Windows.Automation.InvokePattern]$pattern).Invoke()
}
function Wait-Queue($Application, [string[]]$Expected) {
  $deadline = [DateTime]::UtcNow.AddSeconds(25)
  do {
    $actual = @(Queue-Names $Application)
    $actualKey = @($actual | Sort-Object) -join "`n"
    $expectedKey = @($Expected | Sort-Object) -join "`n"
    if ($actual.Count -eq $Expected.Count -and $actualKey -ceq $expectedKey) { return }
    Start-Sleep -Milliseconds 200
  } while ([DateTime]::UtcNow -lt $deadline)
  if ($actual.Count -eq 0) { Blocked 'The WebView2 pending-file controls were not exposed or did not receive the menu selection.' }
  throw 'Pending-file queue has missing, duplicate or unexpected entries.'
}
function Current-App([object]$Previous) {
  $deadline = [DateTime]::UtcNow.AddSeconds(30)
  do {
    $processes = @(Get-Process -Name 'quick-transfer-desktop' -ErrorAction SilentlyContinue)
    foreach ($process in $processes) {
      try {
        if ($process.HasExited) { continue }
        $path = $process.MainModule.FileName
        $start = $process.StartTime.ToUniversalTime().Ticks
      } catch {
        if ($process.HasExited) { continue }
        throw 'Cannot validate the new Quick Transfer process identity.'
      }
      if ($path -ne $c.mainExecutable -or $start -lt $c.startedUtcTicks) { throw 'An unexpected Quick Transfer process appeared.' }
      if (-not @($state.applications | Where-Object { $_.id -eq $process.Id -and $_.startedUtcTicks -eq $start }).Count) {
        $state.applications += [pscustomobject]@{ id = $process.Id; startedUtcTicks = $start; hwnd = 0 }
        Save-State
      }
    }
    if ($processes.Count -eq 1) {
      $process = $processes[0]; $process.Refresh()
      if ($process.MainWindowHandle -ne [IntPtr]::Zero) {
        $visible = @([ShellSmokeNative]::Windows() | Where-Object { [ShellSmokeNative]::ProcessId($_) -eq $process.Id -and [ShellSmokeNative]::IsWindowVisible($_) })
        if ($visible.Count -ne 1) { throw 'Expected exactly one visible native app window.' }
        if ($process.MainWindowTitle -ne '快传') { throw 'Own main window has an unexpected title.' }
        $application = [pscustomobject]@{ id = $process.Id; startedUtcTicks = $process.StartTime.ToUniversalTime().Ticks; hwnd = $process.MainWindowHandle.ToInt64() }
        $state.applications = @($state.applications | Where-Object { $_.id -ne $process.Id }) + @($application); Save-State
        if ($null -ne $Previous -and ($application.id -ne $Previous.id -or $application.hwnd -ne $Previous.hwnd)) { throw 'Warm shell invocation opened a different process or main window.' }
        return $application
      }
    }
    Start-Sleep -Milliseconds 200
  } while ([DateTime]::UtcNow -lt $deadline)
  Blocked 'A single owned native app window did not become available.'
}
function Menu-Roots([IntPtr]$Owner, [long[]]$Before) {
  $roots = @([System.Windows.Automation.AutomationElement]::FromHandle($Owner))
  foreach ($handle in [ShellSmokeNative]::Windows()) {
    if ($handle -ne $Owner -and [ShellSmokeNative]::IsWindowVisible($handle) -and [ShellSmokeNative]::OwnMenu($handle, $Owner, ($Before -notcontains $handle.ToInt64()))) { $roots += [System.Windows.Automation.AutomationElement]::FromHandle($handle) }
  }
  return $roots
}
function Native-WindowInfo([IntPtr]$Handle) {
  return [ordered]@{
    hwnd = $Handle.ToInt64(); class = [ShellSmokeNative]::WindowClass($Handle)
    thread = [ShellSmokeNative]::ThreadId($Handle); process = [ShellSmokeNative]::ProcessId($Handle)
    owner = [ShellSmokeNative]::GetWindow($Handle, 4).ToInt64()
    rootOwner = [ShellSmokeNative]::GetAncestor($Handle, 3).ToInt64()
    guiMenuOwner = [ShellSmokeNative]::MenuOwner($Handle).ToInt64()
    guiFlags = [ShellSmokeNative]::MenuFlags($Handle)
  }
}
function Record-MenuDiagnostic([IntPtr]$Owner, [long[]]$Before, [string]$Round, [string]$Trigger) {
  $diagnostic = [ordered]@{ round = $Round; trigger = $Trigger; ownWindow = $null; foregroundIsOwn = $false; newOwnProcessWindows = @(); scopedRoots = @(); diagnosticError = $null }
  try {
    if ($null -eq (Own-Explorer)) { throw 'Own Explorer location could not be verified for diagnostics.' }
    $diagnostic.ownWindow = Native-WindowInfo $Owner
    $diagnostic.foregroundIsOwn = [ShellSmokeNative]::Under([ShellSmokeNative]::GetForegroundWindow(), $Owner)
    foreach ($handle in [ShellSmokeNative]::Windows()) {
      # Excluded candidates expose only native metadata, never their UI names,
      # titles or contents. Existing/other-process desktop windows are omitted.
      if ($Before -contains $handle.ToInt64() -or -not [ShellSmokeNative]::IsWindowVisible($handle) -or [ShellSmokeNative]::ProcessId($handle) -ne $state.explorer.id) { continue }
      if ($diagnostic.newOwnProcessWindows.Count -ge 24) { break }
      $info = Native-WindowInfo $handle
      $info.provenOwnedMenu = [ShellSmokeNative]::OwnMenu($handle, $Owner, $true)
      $info.visibleMenuItems = @()
      if ($info.provenOwnedMenu -and $info.class -eq '#32768') {
        foreach ($item in [ShellSmokeNative]::PopupItems($handle)) {
          $info.visibleMenuItems += [ordered]@{ menu = $item.menu; index = $item.index; name = $item.text; state = $item.state; type = $item.type; rectangleAvailable = $item.rectangleAvailable; rect = [ordered]@{ left = $item.rect.left; top = $item.rect.top; right = $item.rect.right; bottom = $item.rect.bottom } }
        }
      }
      $diagnostic.newOwnProcessWindows += $info
    }
    $conditions = [System.Windows.Automation.Condition[]]@(
      [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::MenuItem),
      [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Menu),
      [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button))
    $condition = [System.Windows.Automation.OrCondition]::new($conditions)
    foreach ($root in (Menu-Roots $Owner $Before)) {
      $entry = [ordered]@{ hwnd = $root.Current.NativeWindowHandle; class = $root.Current.ClassName; controls = @() }
      foreach ($item in $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condition)) {
        if ($entry.controls.Count -ge 80) { break }
        [object]$pattern = $null
        $canInvoke = $item.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)
        $name = [string]$item.Current.Name
        if ($name.Length -gt 160) { $name = $name.Substring(0, 160) }
        $entry.controls += [ordered]@{ name = $name; type = $item.Current.ControlType.ProgrammaticName; class = $item.Current.ClassName; offscreen = $item.Current.IsOffscreen; invoke = $canInvoke }
      }
      $diagnostic.scopedRoots += $entry
    }
  } catch { $diagnostic.diagnosticError = 'Own-window diagnostic failed (HRESULT ' + $_.Exception.HResult + ').' }
  $report.menuDiagnostics += $diagnostic
}
function Confirm-SelectedPaths($Window, $Selected) {
  $actual = @($Window.Document.SelectedItems() | ForEach-Object { Canonical $_.Path })
  $expected = @($Selected | ForEach-Object { Canonical $_.path })
  if ($actual.Count -ne 2 -or @(Compare-Object ($actual | Sort-Object) ($expected | Sort-Object)).Count) { throw 'Explorer did not actually select exactly the two intended files.' }
}
function Find-Menu([IntPtr]$Owner, [string[]]$Names, [long[]]$Before) {
  $condition = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::MenuItem)
  $matches = @()
  foreach ($root in (Menu-Roots $Owner $Before)) {
    foreach ($item in $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condition)) {
      $name = $item.Current.Name.Replace('&','').Split([char]9)[0].Trim()
      if ($Names -contains $name -and -not $item.Current.IsOffscreen) { $matches += $item }
    }
  }
  # The same popup can occur in the owner provider tree and as its native HWND.
  $unique = @{}
  foreach ($item in $matches) { $key = $item.GetRuntimeId() -join ','; $unique[$key] = $item }
  if ($unique.Count -gt 1) { Blocked 'More than one owned context-menu control matched.' }
  if ($unique.Count -eq 1) { return @($unique.Values)[0] }
  return $null
}
function Find-VisibleClassicMenu([IntPtr]$Owner, [string[]]$Names, [long[]]$Before) {
  $matches = @{}
  foreach ($handle in [ShellSmokeNative]::Windows()) {
    $newlyVisible = $Before -notcontains $handle.ToInt64()
    if (-not [ShellSmokeNative]::IsWindowVisible($handle) -or [ShellSmokeNative]::WindowClass($handle) -ne '#32768' -or -not [ShellSmokeNative]::OwnMenu($handle, $Owner, $newlyVisible)) { continue }
    foreach ($item in [ShellSmokeNative]::PopupItems($handle)) {
      $name = $item.text.Replace('&','').Split([char]9)[0].Trim()
      if ($Names -contains $name -and $item.rectangleAvailable -and ($item.state -band 3) -eq 0 -and ($item.type -band 0x800) -eq 0) {
        $key = [string]$item.menu + ':' + $item.index
        $matches[$key] = [pscustomobject]@{ window = $handle.ToInt64(); menu = $item.menu; index = $item.index; name = $name; newlyVisible = $newlyVisible }
      }
    }
  }
  if ($matches.Count -gt 1) { Blocked 'More than one visible owned native menu item matched.' }
  if ($matches.Count -eq 1) { return @($matches.Values)[0] }
  return $null
}
function Click-VisibleClassicMenu([IntPtr]$Owner, $Item) {
  if ($null -eq (Own-Explorer)) { Blocked 'Owned Explorer location changed before actual menu click.' }
  if (-not [ShellSmokeNative]::ClickPopupItem($Owner, [IntPtr][long]$Item.window, $Item.menu, $Item.index, $Item.name, $Item.newlyVisible)) { Blocked 'Visible native menu rectangle/point/ownership could not be revalidated for actual mouse input.' }
}
function Send-Selection([string]$Round) {
  $window = Own-Explorer
  if ($null -eq $window) { Blocked 'The owned Explorer window changed location or closed.' }
  $owner = [IntPtr][long]$state.explorer.hwnd
  if ([ShellSmokeNative]::ProcessId($owner) -ne $state.explorer.id) { throw 'Explorer HWND process identity changed.' }
  [void][ShellSmokeNative]::ShowWindow($owner, 9)
  [void][ShellSmokeNative]::SetForegroundWindow($owner)
  $root = [System.Windows.Automation.AutomationElement]::FromHandle($owner)
  $condition = [System.Windows.Automation.OrCondition]::new(
    [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::ListItem),
    [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::DataItem))
  $selected = @($c.fixtures | Where-Object { $_.round -eq $Round })
  $first = $true
  $lastItem = $null
  foreach ($fixture in $selected) {
    $parsed = $window.Document.Folder.ParseName($fixture.name)
    $names = @($fixture.name, [IO.Path]::GetFileNameWithoutExtension($fixture.name), [string]$parsed.Name) | Select-Object -Unique
    $matches = @($root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condition) | Where-Object { $names -contains $_.Current.Name })
    if ($matches.Count -ne 1) { Blocked 'Exact fixture list item is not uniquely exposed by Explorer UIA.' }
    [object]$pattern = $null
    if (-not $matches[0].TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$pattern)) { Blocked 'Explorer list item lacks SelectionItemPattern.' }
    if ($first) { ([System.Windows.Automation.SelectionItemPattern]$pattern).Select(); $first = $false } else { ([System.Windows.Automation.SelectionItemPattern]$pattern).AddToSelection() }
    $matches[0].SetFocus()
    $lastItem = $matches[0]
  }
  foreach ($trigger in @('shift_f10','right_click')) {
    if ($null -eq (Own-Explorer)) { Blocked 'Owned Explorer location changed before context-menu input.' }
    if ($trigger -eq 'right_click') {
      [ShellSmokeNative]::CancelOwnMenu($owner)
      Start-Sleep -Milliseconds 200
      [void][ShellSmokeNative]::SetForegroundWindow($owner)
      $lastItem.SetFocus()
    }
    Confirm-SelectedPaths $window $selected
    if (-not [ShellSmokeNative]::Under([ShellSmokeNative]::GetForegroundWindow(), $owner)) { Blocked 'Owned Explorer could not acquire foreground input.' }
    $beforeMenus = @([ShellSmokeNative]::Windows() | Where-Object { [ShellSmokeNative]::IsWindowVisible($_) } | ForEach-Object { $_.ToInt64() })
    if ($trigger -eq 'shift_f10') {
      if (-not [ShellSmokeNative]::ShiftF10()) { Blocked 'Windows did not accept the context-menu keyboard input.' }
    } else {
      $point = $lastItem.GetClickablePoint()
      if (-not $lastItem.Current.BoundingRectangle.Contains($point) -or -not $root.Current.BoundingRectangle.Contains($point)) { Blocked 'Selected item clickable point is outside its owned Explorer bounds.' }
      if (-not [ShellSmokeNative]::RightClick($owner, [int]$point.X, [int]$point.Y)) { Blocked 'Selected item point/foreground was not owned, or actual right-button input was unavailable.' }
    }
    $deadline = [DateTime]::UtcNow.AddSeconds(6)
    $expanded = $false
    do {
      $item = Find-Menu $owner @('发送到其他设备') $beforeMenus
      if ($null -ne $item) {
        Confirm-SelectedPaths $window $selected
        Record-MenuDiagnostic $owner $beforeMenus $Round $trigger
        # A popup disappearing during Invoke can invalidate its UIA element.
        # The real native queue/window result remains mandatory before any pass.
        try { Invoke-Element $item } catch { if ($_.Exception.Message.StartsWith('UNVERIFIED:')) { throw } }
        return [ordered]@{ selectedFiles = @($selected.name); selectedPathsVerified = $true; actualMenuInvoked = $true; trigger = $trigger; menuAccess = 'uia_invoke'; showMoreOptionsInvoked = $expanded }
      }
      $classic = Find-VisibleClassicMenu $owner @('发送到其他设备') $beforeMenus
      if ($null -ne $classic) {
        Confirm-SelectedPaths $window $selected
        Record-MenuDiagnostic $owner $beforeMenus $Round $trigger
        Click-VisibleClassicMenu $owner $classic
        return [ordered]@{ selectedFiles = @($selected.name); selectedPathsVerified = $true; actualMenuInvoked = $true; trigger = $trigger; menuAccess = 'visible_classic_menu_mouse'; menuWindow = $classic.window; menu = $classic.menu; menuIndex = $classic.index; menuText = $classic.name; showMoreOptionsInvoked = $expanded }
      }
      if (-not $expanded) {
        $more = Find-Menu $owner @('Show more options','显示更多选项') $beforeMenus
        if ($null -ne $more) { Invoke-Element $more; $expanded = $true }
        else {
          $classicMore = Find-VisibleClassicMenu $owner @('Show more options','显示更多选项') $beforeMenus
          if ($null -ne $classicMore) { Click-VisibleClassicMenu $owner $classicMore; $expanded = $true }
        }
      }
      Start-Sleep -Milliseconds 200
    } while ([DateTime]::UtcNow -lt $deadline)
    Record-MenuDiagnostic $owner $beforeMenus $Round $trigger
  }
  Blocked 'The actual owned Explorer context menu/legacy menu command was not accessible.'
}
function Cleanup([bool]$UseUI) {
  $cleanupErrors = @()
  if ($UseUI -and $state.applications.Count) {
    try {
      $application = @($state.applications | Where-Object { $_.hwnd -ne 0 }) | Select-Object -Last 1
      if ($null -ne $application -and $null -ne (Own-App $application.id $application.startedUtcTicks)) {
        foreach ($fixture in $c.fixtures) {
          $matches = @((Buttons $application) | Where-Object { $_.Current.Name -eq ('移除 ' + $fixture.name) })
          if ($matches.Count -gt 1) { throw 'Duplicate fixture removal controls.' }
          if ($matches.Count -eq 1) { Invoke-Element $matches[0] }
        }
        Wait-Queue $application @()
        $report.queueClearedByUI = $true
      }
    } catch { $cleanupErrors += 'Synthetic queue could not be confirmed empty through native UIA.' }
  }
  foreach ($application in $state.applications) {
    try {
      $process = Own-App $application.id $application.startedUtcTicks
      if ($null -ne $process) { $process.Kill(); if (-not $process.WaitForExit(10000)) { throw 'Own app failed to exit.' } }
    } catch { $cleanupErrors += 'Owned application process cleanup failed identity/exit validation.' }
  }
  $report.ownAppStopped = @((Get-Process -Name 'quick-transfer-desktop' -ErrorAction SilentlyContinue)).Count -eq 0
  $close = [ordered]@{ initialWindowPresent = $false; quitAttempted = $false; quitHresult = $null; closeMessageSent = $false; finalWindowPresent = $null; errorHresult = $null }
  try {
    if ($null -ne $state.explorer) {
      $handle = [IntPtr][long]$state.explorer.hwnd
      $close.initialWindowPresent = [ShellSmokeNative]::IsWindow($handle)
      if ($close.initialWindowPresent) {
        $window = Own-Explorer
        if ($null -eq $window) { throw 'Owned Explorer location changed; refusing to close another view.' }
        [ShellSmokeNative]::CancelOwnMenu($handle)
        Start-Sleep -Milliseconds 200
        $close.quitAttempted = $true
        # Explorer can disconnect its COM proxy while Quit closes the window.
        # Always observe the native HWND, including after that exception.
        try { $window.Quit() } catch { $close.quitHresult = $_.Exception.HResult }
        $deadline = [DateTime]::UtcNow.AddSeconds(5)
        while ([ShellSmokeNative]::IsWindow($handle) -and [DateTime]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 100 }
        if ([ShellSmokeNative]::IsWindow($handle)) {
          # This is the normal close message to one exact, revalidated private
          # folder window. Never stop the shared explorer.exe process.
          if ($null -eq (Own-Explorer)) { throw 'Owned Explorer path could not be revalidated before WM_CLOSE.' }
          $close.closeMessageSent = [ShellSmokeNative]::PostMessage($handle, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)
          $deadline = [DateTime]::UtcNow.AddSeconds(10)
          while ([ShellSmokeNative]::IsWindow($handle) -and [DateTime]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 100 }
        }
      }
      $close.finalWindowPresent = [ShellSmokeNative]::IsWindow($handle)
      $report.ownExplorerClosed = -not $close.finalWindowPresent
      if (-not $report.ownExplorerClosed) { throw 'Owned Explorer did not close.' }
    }
  } catch { $close.errorHresult = $_.Exception.HResult; $cleanupErrors += 'Owned Explorer cleanup could not be safely confirmed (HRESULT ' + $_.Exception.HResult + ').' }
  $report.explorerCleanup += $close
  return $cleanupErrors
}
if ($Mode -eq 'Recover') {
  $report.status = 'unverified'; $report.stage = 'timeout_recovery'; $report.errors = @(Cleanup $false)
  [IO.File]::WriteAllText($c.recoveryPath, ($report | ConvertTo-Json -Depth 8), [Text.UTF8Encoding]::new($true))
  exit
}
try {
  if (-not [Environment]::UserInteractive) { Blocked 'The runner has no interactive desktop.' }
  $before = @($shell.Windows() | ForEach-Object { [long]$_.HWND })
  $report.stage = 'open_private_explorer'
  $shell.Explore($c.fixtureDir)
  $deadline = [DateTime]::UtcNow.AddSeconds(20)
  do {
    foreach ($window in $shell.Windows()) {
      try {
        if ($before -contains [long]$window.HWND -or [IO.Path]::GetFileName($window.FullName) -ne 'explorer.exe') { continue }
        if ((Canonical ([Uri]$window.LocationURL).LocalPath) -ne (Canonical $c.fixtureDir)) { continue }
        $handle = [IntPtr][long]$window.HWND
        $explorerId = [ShellSmokeNative]::ProcessId($handle)
        $process = Get-Process -Id $explorerId
        if ($process.MainModule.FileName -ne (Join-Path $env:WINDIR 'explorer.exe') -or $process.SessionId -ne [Diagnostics.Process]::GetCurrentProcess().SessionId) { continue }
        $state.explorer = [pscustomobject]@{ hwnd = $handle.ToInt64(); id = $process.Id; startedUtcTicks = $process.StartTime.ToUniversalTime().Ticks }
        Save-State
        break
      } catch { }
    }
    if ($null -ne $state.explorer) { break }
    Start-Sleep -Milliseconds 200
  } while ([DateTime]::UtcNow -lt $deadline)
  if ($null -eq $state.explorer) { Blocked 'No new Explorer HWND for the exact private fixture folder was available; existing windows are not automated.' }
  $report.stage = 'cold_menu'
  $coldMenu = Send-Selection 'cold'
  $application = Current-App $null
  Wait-Queue $application @($c.fixtures | Where-Object { $_.round -eq 'cold' } | ForEach-Object { $_.name })
  $application = Current-App $application
  $report.cold = [ordered]@{ menu = $coldMenu; pid = $application.id; hwnd = $application.hwnd; pendingFiles = 2; oneVisibleMainWindow = $true }
  $report.stage = 'warm_menu'
  $warmMenu = Send-Selection 'warm'
  $warmApplication = Current-App $application
  Wait-Queue $warmApplication @($c.fixtures | ForEach-Object { $_.name })
  $warmApplication = Current-App $application
  $report.warm = [ordered]@{ menu = $warmMenu; pid = $warmApplication.id; hwnd = $warmApplication.hwnd; samePidAndWindow = $true; pendingFiles = 4; priorFilesPreserved = $true; newFilesEachPresentOnce = $true; oneVisibleMainWindow = $true }
  $report.menuInvokedThroughUI = $true
  $report.status = 'passed'; $report.stage = 'completed'
} catch {
  $failure = $_.Exception
  $providerUnavailable = $false
  while ($null -ne $failure) {
    if ($failure -is [System.Windows.Automation.ElementNotAvailableException] -or $failure -is [System.Windows.Automation.ElementNotEnabledException] -or $failure -is [Runtime.InteropServices.COMException]) { $providerUnavailable = $true }
    $failure = $failure.InnerException
  }
  $report.status = if ($_.Exception.Message.StartsWith('UNVERIFIED:') -or $providerUnavailable) { 'unverified' } else { 'failed' }
  $report.errors = @($_.Exception.Message)
} finally {
  $report.errors += @(Cleanup $true)
  if ($report.status -eq 'passed' -and (-not $report.queueClearedByUI -or -not $report.ownAppStopped -or -not $report.ownExplorerClosed -or $report.errors.Count)) { $report.status = 'failed' }
  [IO.File]::WriteAllText($c.reportPath, ($report | ConvertTo-Json -Depth 10), [Text.UTF8Encoding]::new($true))
}
'@
[IO.File]::WriteAllText($driverPath, $driver, $utf8Bom)
$systemPowerShell = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
function Start-Driver([string]$Mode) {
  $info = [Diagnostics.ProcessStartInfo]::new()
  $info.FileName = $systemPowerShell; $info.WorkingDirectory = $workRoot; $info.UseShellExecute = $false; $info.CreateNoWindow = $true
  foreach ($argument in @('-NoProfile','-NonInteractive','-STA','-ExecutionPolicy','Bypass','-File',$driverPath,'-ConfigPath',$configPath,'-Mode',$Mode)) { $info.ArgumentList.Add($argument) }
  [void]$info.Environment.Remove('TAURI_SIGNING_PRIVATE_KEY'); [void]$info.Environment.Remove('TAURI_SIGNING_PRIVATE_KEY_PASSWORD')
  return [Diagnostics.Process]::Start($info)
}
$result = $null
$driverProcess = Start-Driver 'Run'
if (-not $driverProcess.WaitForExit(180000)) {
  $driverProcess.Kill(); [void]$driverProcess.WaitForExit(10000)
  $result = [pscustomobject]@{ status = 'unverified'; stage = 'driver_timeout'; errors = @('Native UIA/Explorer driver exceeded its external timeout.'); queueClearedByUI = $false; ownAppStopped = $false; ownExplorerClosed = $false }
} elseif (Test-Path -LiteralPath $workerReport) {
  $result = Get-Content -LiteralPath $workerReport -Raw | ConvertFrom-Json
} else {
  $result = [pscustomobject]@{ status = 'unverified'; stage = 'driver_unavailable'; errors = @('System PS5.1/UIA driver did not produce an execution report.'); queueClearedByUI = $false; ownAppStopped = $false; ownExplorerClosed = $false }
}
if (-not $result.ownAppStopped -or -not $result.ownExplorerClosed) {
  $recovery = Start-Driver 'Recover'
  if (-not $recovery.WaitForExit(25000)) { $recovery.Kill(); [void]$recovery.WaitForExit(10000); $result.errors += 'Bounded own-window recovery timed out; runner disposal must finish cleanup.' }
  elseif (Test-Path -LiteralPath $recoverReport) {
    $recovered = Get-Content -LiteralPath $recoverReport -Raw | ConvertFrom-Json
    $result.ownAppStopped = $recovered.ownAppStopped; $result.ownExplorerClosed = $recovered.ownExplorerClosed
    $result.errors += @($recovered.errors)
    if ($null -ne $result.PSObject.Properties['explorerCleanup']) { $result.explorerCleanup += @($recovered.explorerCleanup) }
  }
}
$report = [ordered]@{ schemaVersion = 1; run = $env:GITHUB_RUN_ID; status = $result.status; parentVerifiedInstallationRequired = $true; explorerInteractiveSelectionVerified = $result.status -eq 'passed'; realOldToNewUpgrade = $false; realTwoDeviceTransferVerified = $false; fixtures = $fixtures; result = $result }
# Fixture cleanup is exact and does not hide an application/Explorer cleanup failure.
foreach ($fixture in $fixtures) {
  if (Test-Path -LiteralPath $fixture.path) {
    if ((Get-Item -LiteralPath $fixture.path).Length -ne $fixture.bytes -or (Get-FileHash -LiteralPath $fixture.path -Algorithm SHA256).Hash.ToLowerInvariant() -ne $fixture.sha256) { $report.status = 'failed'; $report.explorerInteractiveSelectionVerified = $false; $result.errors += 'Synthetic fixture changed; preserving it instead of deleting.'; continue }
    try { Remove-Item -LiteralPath $fixture.path } catch { $report.status = 'failed'; $report.explorerInteractiveSelectionVerified = $false; $result.errors += 'Synthetic fixture cleanup failed.' }
  }
}
if (@(Get-ChildItem -LiteralPath $FixtureDir -Force).Count -eq 0) { Remove-Item -LiteralPath $FixtureDir }
$report | ConvertTo-Json -Depth 14 | Set-Content -LiteralPath $ReportPath -Encoding utf8
if ($report.status -ne 'passed') { throw ('Explorer cold/warm selection ' + $report.status + ': ' + ($result.errors -join '; ')) }
Write-Host ('Actual Explorer cold/warm multi-selection report: ' + $ReportPath)
