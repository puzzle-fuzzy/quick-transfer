param(
  [Parameter(Mandatory = $true)][string]$CurrentInstallerPath,
  [string]$ReportPath = ''
)
$ErrorActionPreference = 'Stop'
if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT -or $PSVersionTable.PSVersion.Major -lt 7) { throw 'Windows PowerShell 7 parent required.' }
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:GITHUB_REPOSITORY -ne 'yxswy57/quick-transfer' -or $env:GITHUB_RUN_ID -notmatch '^\d+$') { throw 'Only an ephemeral GitHub-hosted runner for this repository is allowed.' }
$repositoryRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$config = Get-Content -LiteralPath (Join-Path $repositoryRoot 'desktop\src-tauri\tauri.conf.json') -Raw | ConvertFrom-Json
$candidateVersion = [string]$config.version
if (-not $candidateVersion -or $config.identifier -ne 'com.yxswy.quick-transfer' -or $config.mainBinaryName -ne 'quick-transfer-desktop' -or $config.bundle.windows.nsis.installMode -ne 'currentUser') { throw 'Unexpected current candidate; the regression target remains the actual 0.2.2 to published 0.2.3 upgrade.' }
$oldCommit = 'b0d9baf2d31fe23449036aeaee1b543510879897'
$publishedSha = '9659ea08a5e6496ff3f357e1caff291ec35b83f190e427ab2e6c58477b42eb2b'
$endpoint = 'https://transfer.yxswy.com/desktop/latest.json'
$target = 'x86_64-pc-windows-msvc'
$currentInstaller = [IO.Path]::GetFullPath($CurrentInstallerPath)
$bundleDirectory = [IO.Path]::GetDirectoryName($currentInstaller)
if (-not $ReportPath) { $ReportPath = Join-Path $bundleDirectory 'update-verification.json' }
$ReportPath = [IO.Path]::GetFullPath($ReportPath)
$runnerTemp = [IO.Path]::GetFullPath($env:RUNNER_TEMP).TrimEnd('\')
if (-not [IO.Path]::IsPathFullyQualified($runnerTemp) -or $runnerTemp -match '["\r\n]' -or -not (Test-Path -LiteralPath $runnerTemp -PathType Container) -or ((Get-Item -LiteralPath $runnerTemp).Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Unsafe runner temp directory.' }
$testRoot = Join-Path $runnerTemp ('quick-transfer-update-' + [guid]::NewGuid().ToString('N'))
$installDirectory = Join-Path $testRoot 'app'
$mainExecutable = Join-Path $installDirectory 'quick-transfer-desktop.exe'
$oldSource = Join-Path $testRoot 'old-source'
$oldPackageDirectory = Join-Path $testRoot 'old-package'
$preserved = Join-Path $testRoot 'current-package'
$oldOutput = Join-Path $bundleDirectory '快传_0.2.2_x64-setup.exe'
$classPath = 'Software\Classes\CLSID\{B9D45E8C-E983-4DBA-A07E-786DEACF401F}'
$verbPath = 'Software\Classes\*\shell\QuickTransfer.SendFiles'
$uninstallPath = 'Software\Microsoft\Windows\CurrentVersion\Uninstall\快传'
$dataPaths = @(
  (Join-Path ([Environment]::GetFolderPath('ApplicationData')) $config.identifier),
  (Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) $config.identifier)
) | Select-Object -Unique
$identityPath = Join-Path $dataPaths[0] 'lan-identity\identity.json'
$originalTarget = $env:CARGO_TARGET_DIR
if (-not $originalTarget -or -not [IO.Path]::IsPathFullyQualified($originalTarget) -or $bundleDirectory -ne (Join-Path $originalTarget "$target\release\bundle\nsis")) { throw 'Use the controlled build entry and its target directory.' }
$preflight = $false
$oldBuildStarted = $false
$installStarted = $false
$installerProcess = $null
$uiProcess = $null
$oldProcess = $null
$preservedFiles = @()
$errors = [Collections.Generic.List[string]]::new()
$report = [ordered]@{ schemaVersion = 1; run = $env:GITHUB_RUN_ID; status = 'running'; candidateVersion = $candidateVersion; oldVersion = '0.2.2'; oldSourceCommit = $oldCommit; version = '0.2.3'; targetVersion = '0.2.3'; endpoint = $endpoint; publishedInstallerSha256 = $publishedSha; oldInstaller = $null; publishedInstaller = $null; ui = $null; upgrade = $null; cleanup = $null; realOldToNewUpgrade = $false; explorerInteractiveSelectionVerified = $false; realTwoDeviceTransferVerified = $false; currentCandidateRepublished = $false }

function Registry-Value([string]$Path, [string]$Name) {
  $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser, [Microsoft.Win32.RegistryView]::Registry64)
  try { $key = $base.OpenSubKey($Path); if ($null -eq $key) { return $null }; try { return $key.GetValue($Name) } finally { $key.Dispose() } } finally { $base.Dispose() }
}
function Any-OwnRegistration {
  foreach ($hive in @([Microsoft.Win32.RegistryHive]::CurrentUser, [Microsoft.Win32.RegistryHive]::LocalMachine)) {
    foreach ($view in @([Microsoft.Win32.RegistryView]::Registry32, [Microsoft.Win32.RegistryView]::Registry64)) {
      $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey($hive, $view)
      try {
        foreach ($path in @($classPath, $verbPath, $uninstallPath)) {
          $key = $base.OpenSubKey($path)
          if ($null -ne $key) { $key.Dispose(); return $true }
        }
      } finally { $base.Dispose() }
    }
  }
  return $false
}
function Own-CleanupDiagnostics {
  $registrations = @()
  foreach ($hive in @([Microsoft.Win32.RegistryHive]::CurrentUser, [Microsoft.Win32.RegistryHive]::LocalMachine)) {
    foreach ($view in @([Microsoft.Win32.RegistryView]::Registry32, [Microsoft.Win32.RegistryView]::Registry64)) {
      $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey($hive, $view)
      try {
        foreach ($entry in @(@{ name = 'clsid'; path = $classPath }, @{ name = 'verb'; path = $verbPath }, @{ name = 'uninstall'; path = $uninstallPath })) {
          $key = $base.OpenSubKey($entry.path)
          if ($null -ne $key) {
            try { $registrations += [ordered]@{ hive = $hive.ToString(); view = $view.ToString(); kind = $entry.name; ownAppPath = $key.GetValue('AppPath') -eq $mainExecutable; ownInstallLocation = ([string]$key.GetValue('InstallLocation')).Trim('"') -eq $installDirectory; displayVersion = [string]$key.GetValue('DisplayVersion') } } finally { $key.Dispose() }
          }
        }
      } finally { $base.Dispose() }
    }
  }
  $leftovers = @()
  if (Test-Path -LiteralPath $installDirectory) {
    $leftovers = @(Get-ChildItem -LiteralPath $installDirectory -Recurse -Force | ForEach-Object {
      [ordered]@{ relativePath = [IO.Path]::GetRelativePath($installDirectory, $_.FullName); directory = $_.PSIsContainer; bytes = $(if ($_.PSIsContainer) { $null } else { $_.Length }); attributes = $_.Attributes.ToString() }
    })
  }
  $moduleOwners = @()
  $unreadableModuleProcesses = 0
  foreach ($process in @(Get-Process -Name 'explorer','msedgewebview2','quick-transfer-desktop' -ErrorAction SilentlyContinue)) {
    try {
      foreach ($module in $process.Modules) {
        if ($module.FileName.StartsWith($installDirectory + '\', [StringComparison]::OrdinalIgnoreCase)) {
          $moduleOwners += [ordered]@{ process = $process.ProcessName; id = $process.Id; relativeModule = [IO.Path]::GetRelativePath($installDirectory, $module.FileName) }
        }
      }
    } catch { $unreadableModuleProcesses += 1 }
  }
  $pendingOwnDeletes = @()
  $system = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::LocalMachine, [Microsoft.Win32.RegistryView]::Registry64)
  try {
    $session = $system.OpenSubKey('SYSTEM\CurrentControlSet\Control\Session Manager')
    if ($null -ne $session) {
      try {
        foreach ($path in @($session.GetValue('PendingFileRenameOperations'))) {
          $path = [string]$path
          if ($path.StartsWith('\??\', [StringComparison]::Ordinal)) { $path = $path.Substring(4) }
          if ($path.StartsWith($installDirectory + '\', [StringComparison]::OrdinalIgnoreCase)) { $pendingOwnDeletes += [IO.Path]::GetRelativePath($installDirectory, $path) }
        }
      } finally { $session.Dispose() }
    }
  } finally { $system.Dispose() }
  return [ordered]@{ remainingRegistrations = $registrations; installDirectoryExists = (Test-Path -LiteralPath $installDirectory); relativeLeftovers = $leftovers; processesWithOwnedModules = $moduleOwners; moduleReadUnavailableCount = $unreadableModuleProcesses; workingDirectoryEvidence = 'Actual process current directories are not exposed by supported process metadata; StartInfo is not treated as actual CWD.'; oldConfiguredStartDirectory = $installDirectory; ownedPendingRebootDeletes = $pendingOwnDeletes; sharedProcessesTerminated = $false }
}
function Start-OwnTool([string]$File, [string[]]$Arguments, [string]$WorkingDirectory, [bool]$StripSigningEnvironment = $true) {
  $info = [Diagnostics.ProcessStartInfo]::new()
  $info.FileName = $File
  $info.WorkingDirectory = $WorkingDirectory
  $info.UseShellExecute = $false
  foreach ($argument in $Arguments) { $info.ArgumentList.Add($argument) }
  if ($StripSigningEnvironment) { [void]$info.Environment.Remove('TAURI_SIGNING_PRIVATE_KEY'); [void]$info.Environment.Remove('TAURI_SIGNING_PRIVATE_KEY_PASSWORD') }
  return [Diagnostics.Process]::Start($info)
}
function Start-OwnNsis([string]$File, [string]$Arguments) {
  $info = [Diagnostics.ProcessStartInfo]::new()
  $info.FileName = $File; $info.Arguments = $Arguments; $info.WorkingDirectory = $testRoot; $info.UseShellExecute = $false
  [void]$info.Environment.Remove('TAURI_SIGNING_PRIVATE_KEY'); [void]$info.Environment.Remove('TAURI_SIGNING_PRIVATE_KEY_PASSWORD')
  return [Diagnostics.Process]::Start($info)
}
function Hash([string]$Path) { return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant() }
function Git-Utf8([string[]]$GitArguments) {
  $info = [Diagnostics.ProcessStartInfo]::new()
  $info.FileName = 'git'; $info.UseShellExecute = $false
  $info.RedirectStandardOutput = $true; $info.RedirectStandardError = $true
  $info.StandardOutputEncoding = [Text.Encoding]::UTF8; $info.StandardErrorEncoding = [Text.Encoding]::UTF8
  foreach ($argument in @('--no-pager','-C',$repositoryRoot) + $GitArguments) { $info.ArgumentList.Add($argument) }
  [void]$info.Environment.Remove('TAURI_SIGNING_PRIVATE_KEY'); [void]$info.Environment.Remove('TAURI_SIGNING_PRIVATE_KEY_PASSWORD')
  $process = [Diagnostics.Process]::Start($info)
  $output = $process.StandardOutput.ReadToEndAsync(); $failure = $process.StandardError.ReadToEndAsync()
  if (-not $process.WaitForExit(60000)) { $process.Kill(); throw 'Own Git metadata command timed out.' }
  if ($process.ExitCode -ne 0) { throw ('Git metadata failed: ' + $failure.GetAwaiter().GetResult()) }
  return $output.GetAwaiter().GetResult()
}
function Remove-OwnData([string]$Path) {
  $deadline = [DateTime]::UtcNow.AddSeconds(15)
  while (Test-Path -LiteralPath $Path) {
    if ((Get-Item -LiteralPath $Path).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Refusing reparse point cleanup.' }
    try { Remove-Item -LiteralPath $Path -Recurse -Force; return }
    catch [IO.IOException], [UnauthorizedAccessException] { if ([DateTime]::UtcNow -ge $deadline) { throw }; Start-Sleep -Milliseconds 200 }
  }
}

try {
  if ((Any-OwnRegistration) -or @(Get-Process -Name 'quick-transfer-desktop' -ErrorAction SilentlyContinue).Count) { throw 'Preexisting own application registration/process; refusing upgrade smoke.' }
  $downloads = Registry-Value 'Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders' '{374DE290-123F-4565-9164-39C4925E467B}'
  if ($downloads) { $downloads = [Environment]::ExpandEnvironmentVariables($downloads) } else { $downloads = Join-Path ([Environment]::GetFolderPath('UserProfile')) 'Downloads' }
  $receiveDirectory = Join-Path $downloads '快传'
  $shortcuts = @((Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) '快传.lnk'), (Join-Path ([Environment]::GetFolderPath('Programs')) '快传.lnk'))
  foreach ($path in @($dataPaths) + @($receiveDirectory) + $shortcuts) { if (Test-Path -LiteralPath $path) { throw 'Preexisting own data/shortcut; refusing to replace it.' } }
  if (Test-Path -LiteralPath $testRoot) { throw 'Private root already exists.' }
  [IO.Directory]::CreateDirectory($testRoot) | Out-Null
  [IO.Directory]::CreateDirectory($oldSource) | Out-Null
  [IO.Directory]::CreateDirectory($oldPackageDirectory) | Out-Null
  [IO.Directory]::CreateDirectory($preserved) | Out-Null
  $preflight = $true
  if ((Test-Path -LiteralPath $oldOutput) -or (Test-Path -LiteralPath ($oldOutput + '.sig'))) { throw 'Pinned old output already exists; refusing to replace an unrelated cached artifact.' }
  $manifestPath = Join-Path $bundleDirectory 'build-manifest.json'
  $manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
  if ($manifest.version -ne $candidateVersion -or $manifest.target -ne $target) { throw 'Current candidate manifest mismatch.' }
  foreach ($entry in $manifest.artifacts) {
    if ([IO.Path]::GetFileName($entry.file) -ne $entry.file -or [IO.Path]::GetFileName($entry.signature) -ne $entry.signature) { throw 'Unsafe current artifact name.' }
    $file = Join-Path $bundleDirectory $entry.file
    if ((Hash $file) -ne $entry.sha256) { throw 'Current candidate digest mismatch before preservation.' }
    foreach ($name in @($entry.file, $entry.signature)) { $preservedFiles += [pscustomobject]@{ name = $name; hash = Hash (Join-Path $bundleDirectory $name) } }
  }
  foreach ($name in @('build-manifest.json', 'install-verification.json')) { if (Test-Path -LiteralPath (Join-Path $bundleDirectory $name)) { $preservedFiles += [pscustomobject]@{ name = $name; hash = Hash (Join-Path $bundleDirectory $name) } } }
  foreach ($entry in $preservedFiles) { Copy-Item -LiteralPath (Join-Path $bundleDirectory $entry.name) -Destination (Join-Path $preserved $entry.name) }
  if ($config.plugins.updater.requireSignedVersion -ne $true -or @($config.plugins.updater.endpoints).Count -ne 1 -or $config.plugins.updater.endpoints[0] -ne $endpoint) { throw 'Unexpected official updater policy.' }
  $latest = Invoke-RestMethod -Uri $endpoint -MaximumRedirection 0 -TimeoutSec 30
  if ($latest.version -ne '0.2.3') { throw 'Official release changed; this pinned regression must be reviewed.' }
  $remote = $latest.platforms.'windows-x86_64'
  $uri = [Uri]$remote.url
  if ($uri.Scheme -ne 'https' -or $uri.Host -ne 'transfer.yxswy.com' -or $uri.Port -ne 443 -or $uri.UserInfo) { throw 'Unexpected official package origin.' }
  $publishedPackage = Join-Path $testRoot 'published-0.2.3.exe'
  Invoke-WebRequest -Uri $uri.AbsoluteUri -MaximumRedirection 0 -TimeoutSec 120 -OutFile $publishedPackage
  if ((Hash $publishedPackage) -ne $publishedSha) { throw 'Official 0.2.3 bytes differ from the frozen CI4 release.' }
  $publicPath = Join-Path $testRoot 'updater.pub'
  [IO.File]::WriteAllBytes($publicPath, [Convert]::FromBase64String($config.plugins.updater.pubkey))
  $verifier = Join-Path $testRoot 'verifier'
  [IO.Directory]::CreateDirectory((Join-Path $verifier 'src')) | Out-Null
  @'
[package]
name = "quick-transfer-update-verifier"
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
 key.verify(&std::fs::read(&a[3]).expect("package"), &sig, true).expect("signature and global comment");
 assert_eq!(sig.trusted_comment().split('\t').find_map(|f| f.strip_prefix("version:")), Some(a[4].as_str()));
}
'@ | Set-Content -LiteralPath (Join-Path $verifier 'src\main.rs') -Encoding utf8
  & cargo +1.100.0 generate-lockfile --offline --manifest-path (Join-Path $verifier 'Cargo.toml')
  if ($LASTEXITCODE) { throw 'Cannot prepare verifier.' }
  & cargo +1.100.0 build --offline --locked --quiet --release --target $target --manifest-path (Join-Path $verifier 'Cargo.toml')
  if ($LASTEXITCODE) { throw 'Cannot build verifier.' }
  $verifierExecutable = Join-Path $env:CARGO_TARGET_DIR "$target\release\quick-transfer-update-verifier.exe"
  function Verify-Package([string]$Package, [string]$Signature, [string]$Version) {
    $sigPath = Join-Path $testRoot ('version-' + $Version + '.minisig')
    [IO.File]::WriteAllBytes($sigPath, [Convert]::FromBase64String($Signature.Trim()))
    & $verifierExecutable $publicPath $sigPath $Package $Version
    if ($LASTEXITCODE) { throw ('Invalid package signature or trusted version ' + $Version) }
  }
  Verify-Package $publishedPackage $remote.signature '0.2.3'
  $report.publishedInstaller = [ordered]@{ sha256 = $publishedSha; signatureVerified = $true; trustedVersion = '0.2.3'; origin = $uri.AbsoluteUri; sourceRun = '49211876704'; sourceCommit = 'b49c43995eec91f04d913d6a2611907d59e199a6' }
  $sevenZip = Join-Path $env:ProgramFiles '7-Zip\7z.exe'
  if (-not (Test-Path -LiteralPath $sevenZip -PathType Leaf)) { throw 'Published payload comparison requires the runner 7-Zip tool.' }
  $publishedExtract = Join-Path $testRoot 'published-payload'
  & $sevenZip x -y '-bso0' '-bsp0' ('-o' + $publishedExtract) $publishedPackage
  if ($LASTEXITCODE) { throw 'Cannot extract the authenticated published payload.' }
  $publishedMain = @(Get-ChildItem -LiteralPath $publishedExtract -Recurse -File -Filter 'quick-transfer-desktop.exe')
  $publishedDll = @(Get-ChildItem -LiteralPath $publishedExtract -Recurse -File -Filter 'quick-transfer-shell-0.2.3.dll')
  if ($publishedMain.Count -ne 1 -or $publishedDll.Count -ne 1) { throw 'Published main executable or versioned DLL not uniquely found.' }
  $expectedMainSha = Hash $publishedMain[0].FullName
  $expectedDllSha = Hash $publishedDll[0].FullName
  $origin = (& git -C $repositoryRoot remote get-url origin).Trim()
  if ($LASTEXITCODE -or $origin -notmatch '^(https://github\.com/|git@github\.com:)yxswy57/quick-transfer(\.git)?$') { throw 'Unexpected source repository remote.' }
  & git -C $repositoryRoot cat-file -e ($oldCommit + '^{commit}') 2>$null
  if ($LASTEXITCODE) { & git -C $repositoryRoot fetch --no-tags --depth 1 origin $oldCommit; if ($LASTEXITCODE) { throw 'Cannot fetch the pinned original source.' } }
  $archive = Join-Path $testRoot 'old-source.zip'
  # Archive raw Git bytes, not the runner's CRLF conversion; .NET decodes ZIP entry names as UTF-8.
  & git -c core.autocrlf=false -c core.eol=lf -C $repositoryRoot archive --format=zip ('--output=' + $archive) $oldCommit
  if ($LASTEXITCODE) { throw 'Cannot archive original source.' }
  [IO.Compression.ZipFile]::ExtractToDirectory($archive, $oldSource, [Text.Encoding]::UTF8, $false)
  $resourcePrefix = 'desktop/integration/macos/'
  $expectedResourcePaths = @()
  $verifiedResources = @()
  foreach ($record in (Git-Utf8 @('ls-tree','-r','-z','--full-tree',$oldCommit,'--','desktop/integration/macos')).Split([char]0)) {
    if (-not $record) { continue }
    $separator = $record.IndexOf([char]9)
    if ($separator -lt 0) { throw 'Unexpected Git resource record.' }
    $header = $record.Substring(0, $separator).Split(' ')
    $resourcePath = $record.Substring($separator + 1)
    if ($header.Count -ne 3 -or $header[1] -ne 'blob' -or $header[0] -notin @('100644','100755') -or -not $resourcePath.StartsWith($resourcePrefix, [StringComparison]::Ordinal)) { throw 'Unexpected original resource entry.' }
    $resourceFile = Join-Path $oldSource $resourcePath
    if (-not (Test-Path -LiteralPath $resourceFile -PathType Leaf)) { throw ('Original UTF-8 resource path was not preserved: ' + $resourcePath) }
    $expectedBytes = [long]((Git-Utf8 @('cat-file','-s',$header[2])).Trim())
    $observedBlob = (Git-Utf8 @('hash-object','--no-filters','--',$resourceFile)).Trim()
    if ((Get-Item -LiteralPath $resourceFile).Length -ne $expectedBytes -or $observedBlob -cne $header[2]) { throw ('Original resource bytes differ from Git: ' + $resourcePath) }
    $expectedResourcePaths += $resourcePath
    $verifiedResources += [ordered]@{ relativePath = $resourcePath; bytes = $expectedBytes; gitBlob = $header[2] }
  }
  if (-not $expectedResourcePaths.Count) { throw 'Original resource tree is empty.' }
  $actualResourcePaths = @(Get-ChildItem -LiteralPath (Join-Path $oldSource 'desktop/integration/macos') -Recurse -File | ForEach-Object { [IO.Path]::GetRelativePath($oldSource, $_.FullName).Replace('\','/') })
  if (@(Compare-Object -ReferenceObject $expectedResourcePaths -DifferenceObject $actualResourcePaths -CaseSensitive).Count) { throw 'Extracted original resource path set differs from Git.' }
  $report.oldSourceVerification = [ordered]@{ archiveFormat = 'zip'; archiveZipSha256 = Hash $archive; resourceUtf8PathsPreserved = $true; resourceBytesMatchGit = $true; resources = $verifiedResources }
  $oldConfig = Get-Content -LiteralPath (Join-Path $oldSource 'desktop\src-tauri\tauri.conf.json') -Raw | ConvertFrom-Json
  if ($oldConfig.version -ne '0.2.2' -or $oldConfig.identifier -ne $config.identifier -or $oldConfig.plugins.updater.pubkey -ne $config.plugins.updater.pubkey -or $oldConfig.plugins.updater.endpoints[0] -ne $endpoint) { throw 'Archived original is not the expected signed 0.2.2 application.' }
  $oldCargoLock = Hash (Join-Path $oldSource 'desktop\src-tauri\Cargo.lock')
  $oldBunLock = Hash (Join-Path $oldSource 'bun.lock')
  Push-Location $oldSource
  try {
    & bun install --frozen-lockfile
    if ($LASTEXITCODE) { throw 'Original locked frontend dependencies failed.' }
    $cli = Join-Path $oldSource 'node_modules\@tauri-apps\cli\tauri.js'
    & (Join-Path $oldSource 'desktop\integration\windows\build.ps1') -Architecture x64
    Push-Location (Join-Path $oldSource 'desktop')
    try { $oldBuildStarted = $true; & bun $cli build --ci --target $target --bundles nsis -- --locked; if ($LASTEXITCODE) { throw 'Original 0.2.2 NSIS build failed.' } } finally { Pop-Location }
  } finally { Pop-Location }
  if ((Hash (Join-Path $oldSource 'desktop\src-tauri\Cargo.lock')) -ne $oldCargoLock -or (Hash (Join-Path $oldSource 'bun.lock')) -ne $oldBunLock) { throw 'Original lockfiles changed.' }
  if (-not (Test-Path -LiteralPath $oldOutput -PathType Leaf)) { throw 'Original NSIS output missing.' }
  $oldPackage = Join-Path $oldPackageDirectory '快传_0.2.2_x64-setup.exe'
  Copy-Item -LiteralPath $oldOutput -Destination $oldPackage
  $oldSignature = Get-Content -LiteralPath ($oldOutput + '.sig') -Raw
  Verify-Package $oldPackage $oldSignature '0.2.2'
  $report.oldInstaller = [ordered]@{ version = '0.2.2'; sourceCommit = $oldCommit; sourceArchiveFormat = 'zip'; sourceArchiveZipSha256 = Hash $archive; originalSourceUnmodified = $true; resourcePathsAndBytesMatchGit = $true; lockfilesPreserved = $true; sha256 = Hash $oldPackage; signatureVerified = $true; trustedVersion = '0.2.2'; oldKnownDefectiveTestGateNotRun = $true }
  # NSIS /D must be last and unquoted. No shell processes selected file names.
  $installerProcess = Start-OwnNsis $oldPackage ('/S /D=' + $installDirectory)
  $installStarted = $true
  if (-not $installerProcess.WaitForExit(180000) -or $installerProcess.ExitCode -ne 0) { throw 'Original 0.2.2 install failed/timed out.' }
  if ([Diagnostics.FileVersionInfo]::GetVersionInfo($mainExecutable).ProductVersion -ne '0.2.2') { throw 'Installed old ProductVersion is not 0.2.2.' }
  if ((Registry-Value $classPath 'AppPath') -ne $mainExecutable -or (Registry-Value ($classPath + '\InprocServer32') '') -ne (Join-Path $installDirectory 'shell-integration\quick-transfer-shell-0.2.2.dll')) { throw 'Original shell registration mismatch.' }
  $syntheticName = 'old-argv-synthetic.txt'
  $synthetic = Join-Path $testRoot $syntheticName
  [IO.File]::WriteAllText($synthetic, 'Synthetic updater argument regression; no user data.')
  $oldProcess = Start-OwnTool $mainExecutable @('--send-files', '--', $synthetic) $installDirectory
  $deadline = [DateTime]::UtcNow.AddSeconds(30)
  while (-not (Test-Path -LiteralPath $identityPath -PathType Leaf)) { if ([DateTime]::UtcNow -ge $deadline -or $oldProcess.HasExited) { throw 'Original LAN identity was not created.' }; Start-Sleep -Milliseconds 200 }
  $identityBefore = Hash $identityPath
  $uiReport = Join-Path $testRoot 'ui-result.json'
  $beforePng = Join-Path ([IO.Path]::GetDirectoryName($ReportPath)) 'windows-update-before.png'
  $afterPng = Join-Path ([IO.Path]::GetDirectoryName($ReportPath)) 'windows-update-after.png'
  $uiDriver = Join-Path $testRoot 'native-uia.ps1'
  $uiSource = @'
param([int]$OldProcessId,[string]$Executable,[string]$SyntheticName,[string]$SyntheticPath,[string]$ResultPath,[string]$BeforePng,[string]$AfterPng)
$ErrorActionPreference='Stop'
$result=[ordered]@{status='running';stage='load_uia';oldPid=$OldProcessId;newPid=$null;actions=@();oldVersionObserved=$false;newVersionObserved=$false;syntheticRemoved=$false;oldArgumentsNotReplayed=$false;screenshots=@();providerButtons=@()}
try {
 Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,System.Drawing
 Add-Type -TypeDefinition @"
using System; using System.Runtime.InteropServices;
public class QtfOwnedWindow {
 [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left,Top,Right,Bottom; }
 [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h,out Rect r);
 [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h,IntPtr dc,uint flags);
 [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h,out uint id);
}
"@
 function Own-Root([int]$ProcessId) {
  $p=Get-Process -Id $ProcessId -ErrorAction Stop
  if ($p.Path -ne $Executable) {throw 'OWN_PROCESS_PATH_MISMATCH'}
  $p.Refresh(); $h=$p.MainWindowHandle
  if ($h -eq [IntPtr]::Zero) {return $null}
  [uint32]$owner=0; [void][QtfOwnedWindow]::GetWindowThreadProcessId($h,[ref]$owner)
  if ($owner -ne $ProcessId) {throw 'OWN_HWND_PID_MISMATCH'}
  return [System.Windows.Automation.AutomationElement]::FromHandle($h)
 }
 function Buttons([int]$ProcessId) {
  $root=Own-Root $ProcessId
  if ($null -eq $root) {return @()}
  $condition=New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty,[System.Windows.Automation.ControlType]::Button)
  return $root.FindAll([System.Windows.Automation.TreeScope]::Descendants,$condition)
 }
 function Wait-Button([int]$ProcessId,[string]$Name,[int]$Seconds=40) {
  $end=[DateTime]::UtcNow.AddSeconds($Seconds)
  do {
   try {
    $buttonMatches=@(Buttons $ProcessId | Where-Object {$_.Current.Name -eq $Name})
    if ($buttonMatches.Count -eq 1) {return $buttonMatches[0]}
    if ($buttonMatches.Count -gt 1) {throw 'UIA_CONTROL_AMBIGUOUS'}
   } catch {
    $base=$_.Exception.GetBaseException()
    if (-not ($base -is [System.Windows.Automation.ElementNotAvailableException]) -and -not ($base -is [Runtime.InteropServices.COMException])) {throw}
   }
   Start-Sleep -Milliseconds 250
  } while ([DateTime]::UtcNow -lt $end)
  try {$result.providerButtons=@(Buttons $ProcessId | ForEach-Object {$_.Current.Name} | Where-Object {$_ -match '^(检查更新|更新到|移除 |选择文件)'})} catch {$result.providerException=$_.Exception.GetType().Name}
  throw ('UIA_CONTROL_UNAVAILABLE: '+$Name)
 }
 function Invoke-Button($Element,[string]$Name) {
  [object]$pattern=$null
  if (-not $Element.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern,[ref]$pattern)) {throw ('UIA_INVOKE_UNAVAILABLE: '+$Name)}
  ([System.Windows.Automation.InvokePattern]$pattern).Invoke()
  $result.actions+=@{name=$Name;invoked=$true;at=[DateTime]::UtcNow.ToString('o')}
 }
 function Capture-OwnWindow([int]$ProcessId,[string]$Path) {
  [void](Own-Root $ProcessId)
  $p=Get-Process -Id $ProcessId
  $rect=New-Object QtfOwnedWindow+Rect
  if (-not [QtfOwnedWindow]::GetWindowRect($p.MainWindowHandle,[ref]$rect)) {return $false}
  $width=$rect.Right-$rect.Left; $height=$rect.Bottom-$rect.Top
  if ($width -le 0 -or $height -le 0 -or $width -gt 4096 -or $height -gt 4096) {return $false}
  $bitmap=New-Object System.Drawing.Bitmap($width,$height)
  $graphics=[System.Drawing.Graphics]::FromImage($bitmap); $dc=$graphics.GetHdc()
  try {$ok=[QtfOwnedWindow]::PrintWindow($p.MainWindowHandle,$dc,2)} finally {$graphics.ReleaseHdc($dc);$graphics.Dispose()}
  try {if ($ok) {$bitmap.Save($Path,[System.Drawing.Imaging.ImageFormat]::Png)}} finally {$bitmap.Dispose()}
  return $ok
 }
 $result.stage='old_window'
 $oldButton=Wait-Button $OldProcessId '检查更新 · 0.2.2'
 $result.oldVersionObserved=$true
 $remove=Wait-Button $OldProcessId ('移除 '+$SyntheticName)
 $result.screenshots+=@{phase='old_0.2.2';captured=(Capture-OwnWindow $OldProcessId $BeforePng);method='PrintWindow_own_HWND'}
 Invoke-Button $remove ('移除 '+$SyntheticName)
 [void](Wait-Button $OldProcessId '选择文件')
 if (@(Buttons $OldProcessId | Where-Object {$_.Current.Name -like '移除 *'}).Count) {throw 'OLD_QUEUE_NOT_EMPTY'}
 $result.syntheticRemoved=$true
 $result.stage='check_official_update'
 Invoke-Button (Wait-Button $OldProcessId '检查更新 · 0.2.2') '检查更新 · 0.2.2'
 $upgrade=Wait-Button $OldProcessId '更新到 0.2.3 并重启' 60
 $result.stage='invoke_update'
 try {Invoke-Button $upgrade '更新到 0.2.3 并重启'} catch {
  if ($_.Exception.Message -match '^UIA_') {throw}
  # Provider calls can race the old process exiting. Only later native/file evidence can pass.
  $result.updateInvokeException=$_.Exception.GetType().Name
 }
 $result.stage='wait_new_native_process'
 $end=[DateTime]::UtcNow.AddSeconds(240)
 $new=$null
 do {
  $old=Get-Process -Id $OldProcessId -ErrorAction SilentlyContinue
  $candidates=@(Get-Process -Name 'quick-transfer-desktop' -ErrorAction SilentlyContinue | Where-Object {$_.Id -ne $OldProcessId -and $_.Path -eq $Executable})
  if ($null -eq $old -and $candidates.Count -eq 1) {$new=$candidates[0];break}
  Start-Sleep -Milliseconds 300
 } while ([DateTime]::UtcNow -lt $end)
 if ($null -eq $new) {throw 'UPDATE_DID_NOT_RESTART_OWN_PROCESS'}
 $result.newPid=$new.Id
 [void](Wait-Button $new.Id '检查更新 · 0.2.3' 40)
 [void](Wait-Button $new.Id '选择文件' 20)
 if (@(Buttons $new.Id | Where-Object {$_.Current.Name -like '移除 *'}).Count) {throw 'OLD_QUEUE_REPLAYED'}
 $command=(Get-CimInstance Win32_Process -Filter ('ProcessId = '+$new.Id)).CommandLine
 if (-not $command -or $command -match '--send-files|--shell-manifest' -or $command.Contains($SyntheticPath)) {throw 'OLD_COMMAND_ARGUMENTS_REPLAYED'}
 $result.newVersionObserved=$true; $result.oldArgumentsNotReplayed=$true; $result.oldProcessExited=$true
 $result.screenshots+=@{phase='updated_0.2.3';captured=(Capture-OwnWindow $new.Id $AfterPng);method='PrintWindow_own_HWND'}
 $result.stage='complete';$result.status='passed'
} catch {
 $result.status=if ($_.Exception.Message -match '^UIA_|Assembly|Could not load') {'not_covered'} else {'failed'}
 $result.error=$_.Exception.Message
} finally {$result | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $ResultPath -Encoding UTF8}
if ($result.status -ne 'passed') {exit 3}
'@
  # Windows PowerShell 5.1 otherwise decodes non-ASCII source as ANSI.
  [IO.File]::WriteAllText($uiDriver, $uiSource, [Text.UTF8Encoding]::new($true))
  $tokens = $null; $parseErrors = $null
  [Management.Automation.Language.Parser]::ParseFile($uiDriver, [ref]$tokens, [ref]$parseErrors) | Out-Null
  if ($parseErrors.Count) { throw 'Native UIA driver parse failed.' }
  $powershell = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $uiProcess = Start-OwnTool $powershell @('-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-MTA','-File',$uiDriver,'-OldProcessId',$oldProcess.Id.ToString(),'-Executable',$mainExecutable,'-SyntheticName',$syntheticName,'-SyntheticPath',$synthetic,'-ResultPath',$uiReport,'-BeforePng',$beforePng,'-AfterPng',$afterPng) $testRoot
  if (-not $uiProcess.WaitForExit(420000)) {
    $uiProcess.Kill(); [void]$uiProcess.WaitForExit(10000)
    $report.ui = [pscustomobject]@{ status = 'not_covered'; stage = 'uia_client_timeout'; error = 'Native provider did not return within the bounded client lifetime.' }
    throw 'Owned UIA client timed out; provider may be blocked. No JS fallback was used.'
  }
  if (Test-Path -LiteralPath $uiReport) { $report.ui = Get-Content -LiteralPath $uiReport -Raw | ConvertFrom-Json }
  if ($uiProcess.ExitCode -ne 0 -or $report.ui.status -ne 'passed') { throw ('Native UI upgrade not completed: ' + $report.ui.stage + ' / ' + $report.ui.error) }
  if ([Diagnostics.FileVersionInfo]::GetVersionInfo($mainExecutable).ProductVersion -ne '0.2.3' -or (Hash $mainExecutable) -ne $expectedMainSha) { throw 'Updated main executable differs from the authenticated published payload.' }
  $newDll = Join-Path $installDirectory 'shell-integration\quick-transfer-shell-0.2.3.dll'
  if ((Registry-Value $classPath 'AppPath') -ne $mainExecutable -or (Registry-Value ($classPath + '\InprocServer32') '') -ne $newDll -or (Hash $newDll) -ne $expectedDllSha) { throw 'Updated shell DLL/registration differs from the published payload.' }
  $identityAfter = Hash $identityPath
  if ($identityBefore -ne $identityAfter) { throw 'LAN identity changed across the update.' }
  $report.upgrade = [ordered]@{ installedProductVersion = '0.2.3'; mainPayloadSha256 = $expectedMainSha; shellDllPayloadSha256 = $expectedDllSha; publishedPayloadMatched = $true; identityHashBefore = $identityBefore; identityHashAfter = $identityAfter; identityPreserved = $true; newProcessId = $report.ui.newPid; oldArgumentsNotReplayed = $true; nativeVersionControlObserved = $true }
  $report.realOldToNewUpgrade = $true
} catch { $errors.Add($_.Exception.Message) }
finally {
  if ($preflight) {
    try {
      if ($null -ne $uiProcess -and ($null -eq $report.ui -or ($report.ui.status -ne 'passed' -and $report.ui.stage -in @('invoke_update','wait_new_native_process','uia_client_timeout')))) {
        $report.cleanup = [ordered]@{ deferredToEphemeralRunnerDisposal = $true; reason = 'Updater installer completion could not be established; no concurrent uninstall or data deletion.' }
        throw 'Cleanup deferred: an updater installer may still be running. No installer or unrelated process was terminated.'
      }
      foreach ($process in @(Get-Process -Name 'quick-transfer-desktop' -ErrorAction SilentlyContinue | Where-Object {$_.Path -eq $mainExecutable})) { $process.Kill(); if (-not $process.WaitForExit(10000)) { throw 'Own synthetic test process cleanup timed out.' } }
      if ($installStarted) {
        if ($null -ne $installerProcess -and -not $installerProcess.HasExited) { throw 'Own installer still running; no concurrent cleanup.' }
        $uninstaller = Join-Path $installDirectory 'uninstall.exe'
        if (-not (Test-Path -LiteralPath $uninstaller -PathType Leaf)) { throw 'Own uninstaller missing.' }
        $uninstall = Start-OwnNsis $uninstaller '/S'
        if (-not $uninstall.WaitForExit(60000) -or $uninstall.ExitCode -ne 0) { throw 'Own uninstall failed.' }
        $end = [DateTime]::UtcNow.AddSeconds(30)
        do {
          $keys = Any-OwnRegistration
          $files = (Test-Path -LiteralPath $installDirectory) -and @(Get-ChildItem -LiteralPath $installDirectory -Force).Count -gt 0
          if (-not $keys -and -not $files) { break }
          Start-Sleep -Milliseconds 200
        } while ([DateTime]::UtcNow -lt $end)
        if ($keys -or $files) {
          try { $report.cleanupDiagnostics = Own-CleanupDiagnostics } catch { $report.cleanupDiagnostics = [ordered]@{ collectionFailed = $true; error = $_.Exception.Message } }
          throw 'Own uninstaller left registration or installed files.'
        }
        $report.cleanup = [ordered]@{ ownProcessesStopped = $true; ownUninstallerSucceeded = $true; shellAndUninstallRegistrationAbsent = $true; installedFilesAbsent = $true }
      }
      foreach ($path in $dataPaths) { Remove-OwnData $path }
      if (Test-Path -LiteralPath $receiveDirectory) { if (@(Get-ChildItem -LiteralPath $receiveDirectory -Force).Count) { throw 'Unexpected received files; not removed.' }; Remove-Item -LiteralPath $receiveDirectory }
      foreach ($shortcut in $shortcuts) { if (Test-Path -LiteralPath $shortcut) { throw 'Own shortcut remained after uninstall.' } }
    } catch { $errors.Add($_.Exception.Message) }
    try {
      foreach ($entry in $preservedFiles) {
        $copy = Join-Path $preserved $entry.name
        if ((Hash $copy) -ne $entry.hash) { throw 'Preserved current candidate changed.' }
        Copy-Item -LiteralPath $copy -Destination (Join-Path $bundleDirectory $entry.name) -Force
        if ((Hash (Join-Path $bundleDirectory $entry.name)) -ne $entry.hash) { throw 'Current candidate restore mismatch.' }
      }
      if ($oldBuildStarted) { foreach ($path in @($oldOutput, ($oldOutput + '.sig'))) { if (Test-Path -LiteralPath $path -PathType Leaf) { Remove-Item -LiteralPath $path -Force } } }
      $report.currentCandidatePreserved = $true
    } catch { $errors.Add($_.Exception.Message) }
    if ($errors.Count -eq 0) { Remove-OwnData $testRoot }
  }
  $env:CARGO_TARGET_DIR = $originalTarget
  $report.status = if ($errors.Count) { 'failed' } else { 'passed' }
  if ($null -ne $report.ui -and $report.ui.status -eq 'not_covered') { $report.status = 'not_covered' }
  $report.errors = $errors.ToArray()
  $report | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath $ReportPath -Encoding utf8
}
if ($report.status -ne 'passed') { throw ('Windows native updater regression: ' + ($errors -join '; ')) }
Write-Host ('Actual Windows 0.2.2 to published 0.2.3 UI update report: ' + $ReportPath)
