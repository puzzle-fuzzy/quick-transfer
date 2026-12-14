param(
  [Parameter(Mandatory = $true)][string]$InstallerPath,
  [ValidateSet('x64','ARM64')][string]$Architecture = 'x64',
  [switch]$TestShell,
  [string]$ReportPath = ''
)
$ErrorActionPreference = 'Stop'
if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT -or $PSVersionTable.PSVersion.Major -lt 7) { throw 'This isolated smoke requires PowerShell 7 on Windows.' }
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:GITHUB_RUN_ID -notmatch '^\d+$') { throw 'Refusing installation outside an ephemeral GitHub-hosted Windows runner.' }
$repositoryRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$config = Get-Content -LiteralPath (Join-Path $repositoryRoot 'desktop\src-tauri\tauri.conf.json') -Raw | ConvertFrom-Json
if ($config.identifier -ne 'com.yxswy.quick-transfer' -or $config.mainBinaryName -ne 'quick-transfer-desktop' -or $config.bundle.windows.nsis.installMode -ne 'currentUser' -or $config.plugins.updater.requireSignedVersion -ne $true) { throw 'Unexpected application or installer scope.' }
$installer = [IO.Path]::GetFullPath($InstallerPath)
if ([IO.Path]::GetExtension($installer) -ne '.exe' -or -not (Test-Path -LiteralPath $installer -PathType Leaf)) { throw 'Expected the generated NSIS executable.' }
if (-not $ReportPath) { $ReportPath = Join-Path ([IO.Path]::GetDirectoryName($installer)) 'install-verification.json' }
$ReportPath = [IO.Path]::GetFullPath($ReportPath)
$runnerTemp = [IO.Path]::GetFullPath($env:RUNNER_TEMP).TrimEnd('\')
if (-not [IO.Path]::IsPathFullyQualified($runnerTemp) -or $runnerTemp -match '["\r\n]' -or -not (Test-Path -LiteralPath $runnerTemp -PathType Container)) { throw 'Unsafe RUNNER_TEMP.' }
if ((Get-Item -LiteralPath $runnerTemp).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'RUNNER_TEMP must not be a reparse point.' }
$testRoot = Join-Path $runnerTemp ('quick-transfer-install-' + [guid]::NewGuid().ToString('N'))
$installDirectory = Join-Path $testRoot 'app'
$mainExecutable = Join-Path $installDirectory ($config.mainBinaryName + '.exe')
$classPath = 'Software\Classes\CLSID\{B9D45E8C-E983-4DBA-A07E-786DEACF401F}'
$verbPath = 'Software\Classes\*\shell\QuickTransfer.SendFiles'
$target = @{ x64 = 'x86_64-pc-windows-msvc'; ARM64 = 'aarch64-pc-windows-msvc' }[$Architecture]
$registryView = if ($Architecture -eq 'x64' -or $Architecture -eq 'ARM64') { [Microsoft.Win32.RegistryView]::Registry64 } else { [Microsoft.Win32.RegistryView]::Registry32 }
$ownedProcess = $null
$installerProcess = $null
$installStarted = $false
$preflightPassed = $false
$errors = [Collections.Generic.List[string]]::new()
$createdDataPaths = @()
$report = [ordered]@{ schemaVersion = 1; version = $config.version; run = $env:GITHUB_RUN_ID; status = 'running'; signatureVerified = $false; installer = $null; registration = $null; startup = $null; cleanup = $null; realOldToNewUpgrade = $false; explorerInteractiveSelectionVerified = $false }

function Open-RegistryBase([Microsoft.Win32.RegistryHive]$Hive, [Microsoft.Win32.RegistryView]$View) {
  return [Microsoft.Win32.RegistryKey]::OpenBaseKey($Hive, $View)
}
function Registry-KeyExists([Microsoft.Win32.RegistryHive]$Hive, [Microsoft.Win32.RegistryView]$View, [string]$Path) {
  $base = Open-RegistryBase $Hive $View
  try { $key = $base.OpenSubKey($Path); if ($null -eq $key) { return $false }; $key.Dispose(); return $true } finally { $base.Dispose() }
}
function Registry-Value([string]$Path, [string]$Name) {
  $base = Open-RegistryBase ([Microsoft.Win32.RegistryHive]::CurrentUser) $registryView
  try { $key = $base.OpenSubKey($Path); if ($null -eq $key) { return $null }; try { return $key.GetValue($Name) } finally { $key.Dispose() } } finally { $base.Dispose() }
}
function Raw-ApplicationUninstallEntries {
  foreach ($hive in @([Microsoft.Win32.RegistryHive]::CurrentUser, [Microsoft.Win32.RegistryHive]::LocalMachine)) {
    foreach ($view in @([Microsoft.Win32.RegistryView]::Registry32, [Microsoft.Win32.RegistryView]::Registry64)) {
      $base = Open-RegistryBase $hive $view
      try {
        $parent = $base.OpenSubKey('Software\Microsoft\Windows\CurrentVersion\Uninstall')
        if ($null -eq $parent) { continue }
        try {
          foreach ($name in $parent.GetSubKeyNames()) {
            $key = $parent.OpenSubKey($name)
            if ($null -eq $key) { continue }
            try {
              if ($key.GetValue('DisplayName') -eq $config.productName -or $key.GetValue('MainBinaryName') -eq ($config.mainBinaryName + '.exe')) {
                $location = [string]$key.GetValue('InstallLocation')
                [pscustomobject]@{ hive = $hive.ToString(); view = $view.ToString(); key = $name; canonicalKey = ('Software\Microsoft\Windows\CurrentVersion\Uninstall\' + $name).ToUpperInvariant(); location = $location; canonicalLocation = $location.Trim('"').TrimEnd('\').ToUpperInvariant(); version = [string]$key.GetValue('DisplayVersion') }
              }
            } finally { $key.Dispose() }
          }
        } finally { $parent.Dispose() }
      } finally { $base.Dispose() }
    }
  }
}
function Application-UninstallEntries {
  # HKCU uninstall entries can be shared by both WOW64 views. Count physical entries once.
  Raw-ApplicationUninstallEntries | Sort-Object -Property hive,canonicalKey,canonicalLocation,version -Unique
}
function Any-ShellRegistration {
  foreach ($hive in @([Microsoft.Win32.RegistryHive]::CurrentUser, [Microsoft.Win32.RegistryHive]::LocalMachine)) {
    foreach ($view in @([Microsoft.Win32.RegistryView]::Registry32, [Microsoft.Win32.RegistryView]::Registry64)) {
      if ((Registry-KeyExists $hive $view $classPath) -or (Registry-KeyExists $hive $view $verbPath)) { return $true }
    }
  }
  return $false
}
function Start-ExactExecutable([string]$Path, [string]$Arguments, [string]$WorkingDirectory) {
  if ($Path -match '["\r\n]') { throw 'Invalid executable path.' }
  $info = [Diagnostics.ProcessStartInfo]::new()
  $info.FileName = $Path
  $info.Arguments = $Arguments
  $info.WorkingDirectory = $WorkingDirectory
  $info.UseShellExecute = $false
  return [Diagnostics.Process]::Start($info)
}
function Assert-PE([string]$Path, [bool]$IsDll) {
  $bytes = [IO.File]::ReadAllBytes($Path)
  if ($bytes.Length -lt 64 -or [BitConverter]::ToUInt16($bytes, 0) -ne 0x5a4d) { throw 'Missing MZ header.' }
  $offset = [BitConverter]::ToUInt32($bytes, 0x3c)
  if ($offset + 24 -ge $bytes.Length -or [BitConverter]::ToUInt32($bytes, $offset) -ne 0x4550) { throw 'Missing PE header.' }
  $flags = [BitConverter]::ToUInt16($bytes, $offset + 22)
  if ([bool]($flags -band 0x2000) -ne $IsDll) { throw 'Incorrect PE DLL flag.' }
  return [BitConverter]::ToUInt16($bytes, $offset + 4)
}
function Remove-OwnEphemeralData([string]$Path) {
  $deadline = [DateTime]::UtcNow.AddSeconds(15)
  while (Test-Path -LiteralPath $Path) {
    if ((Get-Item -LiteralPath $Path).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Refusing reparse-point application data cleanup.' }
    try { Remove-Item -LiteralPath $Path -Recurse -Force; return }
    catch [IO.IOException], [UnauthorizedAccessException] {
      if ([DateTime]::UtcNow -ge $deadline) { throw }
      # WebView2 may briefly retain our fresh data directory after its parent exits.
      Start-Sleep -Milliseconds 200
    }
  }
}

try {
  if (Any-ShellRegistration) { throw 'Existing Quick Transfer shell registration; refusing to replace it.' }
  if (@(Application-UninstallEntries).Count -gt 0 -or @(Get-Process -Name $config.mainBinaryName -ErrorAction SilentlyContinue).Count -gt 0) { throw 'Existing Quick Transfer installation/process; refusing this smoke.' }
  $createdDataPaths = @(
    (Join-Path ([Environment]::GetFolderPath('ApplicationData')) $config.identifier),
    (Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) $config.identifier)
  ) | Select-Object -Unique
  $downloads = Registry-Value 'Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders' '{374DE290-123F-4565-9164-39C4925E467B}'
  if ($downloads) { $downloads = [Environment]::ExpandEnvironmentVariables($downloads) } else { $downloads = Join-Path ([Environment]::GetFolderPath('UserProfile')) 'Downloads' }
  $receiveDirectory = Join-Path $downloads $config.productName
  $shortcuts = @(
    (Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) ($config.productName + '.lnk')),
    (Join-Path ([Environment]::GetFolderPath('Programs')) ($config.productName + '.lnk'))
  )
  foreach ($shortcut in $shortcuts) { if (Test-Path -LiteralPath $shortcut) { throw 'Existing same-name shortcut; refusing to replace it.' } }
  foreach ($path in @($createdDataPaths) + @($receiveDirectory)) { if (Test-Path -LiteralPath $path) { throw 'Existing application data/receive directory; refusing to touch it.' } }
  if (Test-Path -LiteralPath $testRoot) { throw 'Private test root already exists.' }
  [IO.Directory]::CreateDirectory($testRoot) | Out-Null
  $preflightPassed = $true
  $manifest = Get-Content -LiteralPath (Join-Path ([IO.Path]::GetDirectoryName($installer)) 'build-manifest.json') -Raw | ConvertFrom-Json
  $commit = (& git -C $repositoryRoot rev-parse HEAD).Trim()
  if ($LASTEXITCODE -or $manifest.commit -ne $commit -or $manifest.version -ne $config.version -or $manifest.target -ne $target) { throw 'Installer manifest does not match this source/version/target.' }
  $entry = @($manifest.artifacts | Where-Object { $_.file -eq [IO.Path]::GetFileName($installer) })
  if ($entry.Count -ne 1) { throw 'Installer missing from build manifest.' }
  $hash = (Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($hash -ne $entry[0].sha256 -or (Get-Item -LiteralPath $installer).Length -ne $entry[0].bytes) { throw 'Installer digest/length mismatch.' }
  if ([IO.Path]::GetFileName($entry[0].signature) -ne $entry[0].signature) { throw 'Unsafe signature filename.' }
  $signature = Get-Content -LiteralPath (Join-Path ([IO.Path]::GetDirectoryName($installer)) $entry[0].signature) -Raw
  $publicPath = Join-Path $testRoot 'updater.pub'
  $signaturePath = Join-Path $testRoot 'package.minisig'
  [IO.File]::WriteAllBytes($publicPath, [Convert]::FromBase64String($config.plugins.updater.pubkey))
  [IO.File]::WriteAllBytes($signaturePath, [Convert]::FromBase64String($signature.Trim()))
  # A temporary verifier uses the already-cached, zero-dependency crate used by the updater.
  $verifier = Join-Path $testRoot 'verifier'
  [IO.Directory]::CreateDirectory((Join-Path $verifier 'src')) | Out-Null
  @'
[package]
name = "quick-transfer-install-verifier"
version = "0.0.0"
edition = "2024"
[workspace]
[dependencies]
minisign-verify = "=0.3.2"
'@ | Set-Content -LiteralPath (Join-Path $verifier 'Cargo.toml') -Encoding utf8
  @'
use minisign_verify::{PublicKey, Signature};
fn main() {
  let a: Vec<String> = std::env::args().collect();
  let key = PublicKey::from_file(&a[1]).expect("public key");
  let sig = Signature::from_file(&a[2]).expect("signature");
  key.verify(&std::fs::read(&a[3]).expect("installer"), &sig, true).expect("signature verification");
  assert_eq!(sig.trusted_comment().split('\t').find_map(|f| f.strip_prefix("version:")), Some(a[4].as_str()));
  println!("Updater signature and trusted version verified.");
}
'@ | Set-Content -LiteralPath (Join-Path $verifier 'src\main.rs') -Encoding utf8
  & cargo +1.100.0 generate-lockfile --offline --manifest-path (Join-Path $verifier 'Cargo.toml')
  if ($LASTEXITCODE) { throw 'Cannot prepare offline signature verifier.' }
  & cargo +1.100.0 run --offline --locked --quiet --release --target $target --manifest-path (Join-Path $verifier 'Cargo.toml') -- $publicPath $signaturePath $installer $config.version
  if ($LASTEXITCODE) { throw 'Installer signature/trusted version verification failed.' }
  Assert-PE $installer $false | Out-Null
  $report.signatureVerified = $true
  $report.installer = [ordered]@{ sha256 = $hash; bytes = (Get-Item -LiteralPath $installer).Length; authenticode = (Get-AuthenticodeSignature -LiteralPath $installer).Status.ToString() }
  # NSIS requires /D last and unquoted, including when its value has spaces. No shell is used.
  $installerProcess = Start-ExactExecutable $installer ('/S /D=' + $installDirectory) $testRoot
  $installStarted = $true
  if (-not $installerProcess.WaitForExit(180000)) { throw 'NSIS install timed out; refusing concurrent uninstall.' }
  if ($installerProcess.ExitCode -ne 0) { throw ('NSIS install failed: ' + $installerProcess.ExitCode) }
  $dll = Join-Path $installDirectory ('shell-integration\quick-transfer-shell-' + $config.version + '.dll')
  $expectedDll = Join-Path $repositoryRoot ('desktop\integration\windows\dist\' + $Architecture.ToLowerInvariant() + '\quick-transfer-shell.dll')
  if (-not (Test-Path -LiteralPath $mainExecutable -PathType Leaf) -or -not (Test-Path -LiteralPath $dll -PathType Leaf)) { throw 'Installed executable or versioned shell DLL missing.' }
  if (Test-Path -LiteralPath (Join-Path $installDirectory 'integration\macos')) { throw 'Windows installer must not contain macOS Finder resources.' }
  $report.platformResources = [ordered]@{ macOsFinderResourcesAbsent = $true }
  $machine = Assert-PE $mainExecutable $false
  $dllMachine = Assert-PE $dll $true
  $expectedMachine = if ($Architecture -eq 'x64') { 0x8664 } else { 0xaa64 }
  if ($machine -ne $expectedMachine -or $dllMachine -ne $expectedMachine) { throw 'Installed PE architecture mismatch.' }
  $productVersion = [Diagnostics.FileVersionInfo]::GetVersionInfo($mainExecutable).ProductVersion
  if ($productVersion -ne $config.version) { throw ('Installed ProductVersion mismatch: ' + $productVersion) }
  if ((Get-FileHash -LiteralPath $dll -Algorithm SHA256).Hash -ne (Get-FileHash -LiteralPath $expectedDll -Algorithm SHA256).Hash) { throw 'Installed shell DLL differs from the built DLL.' }
  if ((Registry-Value $classPath 'AppPath') -ne $mainExecutable -or (Registry-Value ($classPath + '\InprocServer32') '') -ne $dll -or (Registry-Value $verbPath 'ExplorerCommandHandler') -ne '{B9D45E8C-E983-4DBA-A07E-786DEACF401F}' -or (Registry-Value $verbPath 'MUIVerb') -ne '发送到其他设备' -or (Registry-Value $verbPath 'MultiSelectModel') -ne 'Player') { throw 'Installed shell registration mismatch.' }
  $uninstallEntries = @(Application-UninstallEntries)
  if ($uninstallEntries.Count -ne 1 -or $uninstallEntries[0].hive -ne 'CurrentUser' -or $uninstallEntries[0].location.Trim('"') -ne $installDirectory -or $uninstallEntries[0].version -ne $config.version) { throw 'Installed current-user uninstall registration mismatch.' }
  $report.registration = [ordered]@{ currentUserOnly = $true; verb = $true; clsid = $true; versionedDll = $true; mainPeMachine = $machine; dllPeMachine = $dllMachine; productVersion = $productVersion }
  if ($TestShell) {
    $shellReportPath = Join-Path ([IO.Path]::GetDirectoryName($installer)) 'shell-verification.json'
    try {
      & (Join-Path $PSScriptRoot 'test-windows-shell.ps1') -MainExecutable $mainExecutable -FixtureDir (Join-Path $testRoot 'shell-fixtures') -ReportPath $shellReportPath
    } finally {
      if (Test-Path -LiteralPath $shellReportPath -PathType Leaf) {
        $shellReport = Get-Content -LiteralPath $shellReportPath -Raw | ConvertFrom-Json
        $report.explorerInteractiveSelectionVerified = $shellReport.status -eq 'passed' -and $shellReport.explorerInteractiveSelectionVerified -eq $true
      }
    }
  }
  $ownedProcess = Start-ExactExecutable $mainExecutable '' $installDirectory
  $ownedStart = $ownedProcess.StartTime.ToUniversalTime().Ticks
  $deadline = [DateTime]::UtcNow.AddSeconds(20)
  do {
    Start-Sleep -Milliseconds 200
    $ownedProcess.Refresh()
    if ($ownedProcess.HasExited) { throw ('Own app exited during startup: ' + $ownedProcess.ExitCode) }
    $window = $ownedProcess.MainWindowHandle
  } while ($window -eq [IntPtr]::Zero -and [DateTime]::UtcNow -lt $deadline)
  if ($window -ne [IntPtr]::Zero -and $ownedProcess.MainWindowTitle -ne '快传') { throw 'Own native window has an unexpected title.' }
  $interactive = [Environment]::UserInteractive -and $ownedProcess.SessionId -eq [Diagnostics.Process]::GetCurrentProcess().SessionId
  $report.startup = [ordered]@{ pid = $ownedProcess.Id; startedWithFileArguments = $false; freshApplicationData = -not $TestShell; mainWindowHandleFound = $window -ne [IntPtr]::Zero; mainWindowTitle = $ownedProcess.MainWindowTitle; interactiveSession = $interactive; nativeWindowVerified = $window -ne [IntPtr]::Zero -and $interactive; outcome = $(if ($window -ne [IntPtr]::Zero -and $interactive) { 'native_window_started' } else { 'process_only_native_UI_not_verified' }) }
} catch {
  $errors.Add($_.Exception.Message)
} finally {
  if ($preflightPassed) {
    try {
      if ($null -ne $ownedProcess -and -not $ownedProcess.HasExited) {
        $actual = [Diagnostics.Process]::GetProcessById($ownedProcess.Id)
        if ($actual.MainModule.FileName -ne $mainExecutable -or $actual.StartTime.ToUniversalTime().Ticks -ne $ownedStart) { throw 'Own PID/path identity changed; refusing process cleanup.' }
        if ((Test-Path -LiteralPath $receiveDirectory) -and @(Get-ChildItem -LiteralPath $receiveDirectory -Force).Count -gt 0) { throw 'Unexpected received files; refusing nonempty-state cleanup.' }
        # A fresh, single instance was started with no file arguments. This only stops our own empty smoke PID.
        $actual.Kill()
        if (-not $actual.WaitForExit(10000)) { throw 'Own empty smoke process did not exit.' }
      }
      if ($installStarted) {
        if ($null -ne $installerProcess -and -not $installerProcess.HasExited) { throw 'Installer still running; cleanup deferred to runner disposal.' }
        $uninstaller = Join-Path $installDirectory 'uninstall.exe'
        if (-not (Test-Path -LiteralPath $uninstaller -PathType Leaf)) { throw 'Own uninstaller missing; no broad deletion was attempted.' }
        $uninstall = Start-ExactExecutable $uninstaller '/S' $testRoot
        if (-not $uninstall.WaitForExit(60000) -or $uninstall.ExitCode -ne 0) { throw 'Own uninstaller failed or timed out.' }
        # NSIS may launch a temporary uninstaller child. Observe its cleanup, never kill unrelated processes.
        $deadline = [DateTime]::UtcNow.AddSeconds(30)
        do {
          $keysRemain = Any-ShellRegistration
          $filesRemain = (Test-Path -LiteralPath $installDirectory) -and @(Get-ChildItem -LiteralPath $installDirectory -Force).Count -gt 0
          if (-not $keysRemain -and -not $filesRemain -and @(Application-UninstallEntries).Count -eq 0) { break }
          Start-Sleep -Milliseconds 200
        } while ([DateTime]::UtcNow -lt $deadline)
        if ($keysRemain -or $filesRemain -or @(Application-UninstallEntries).Count -gt 0) { throw 'Uninstaller left owned registration/files; preserving evidence instead of masking cleanup.' }
        $report.cleanup = [ordered]@{ ownEmptyProcessStopped = $true; uninstallSucceeded = $true; shellRegistrationAbsent = $true; installedFilesAbsent = $true; uninstallRegistrationAbsent = $true }
      }
      foreach ($shortcut in $shortcuts) { if (Test-Path -LiteralPath $shortcut) { throw 'Uninstaller left its own shortcut.' } }
      foreach ($path in $createdDataPaths) { Remove-OwnEphemeralData $path }
      if (Test-Path -LiteralPath $receiveDirectory) { Remove-Item -LiteralPath $receiveDirectory }
      $report.ephemeralDataCleanup = [ordered]@{ freshDataRemovedByHarness = $true; separateFromInstallerUninstallChecks = $true; unrelatedWebViewProcessesTerminated = $false }
      Remove-Item -LiteralPath $testRoot -Recurse -Force
    } catch { $errors.Add($_.Exception.Message) }
  }
  $report.status = if ($errors.Count) { 'failed' } else { 'passed' }
  $report.errors = $errors.ToArray()
  $report | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $ReportPath -Encoding utf8
}
if ($errors.Count) { throw ('Isolated Windows install smoke failed: ' + ($errors -join '; ')) }
Write-Host ('Isolated Windows install/start/uninstall report: ' + $ReportPath)
