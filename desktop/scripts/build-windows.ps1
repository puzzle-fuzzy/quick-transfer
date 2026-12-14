param(
  [ValidateSet('x64','ARM64')][string]$Architecture = 'x64',
  [switch]$SkipInstall,
  [switch]$RequireSigning,
  [switch]$TestInstall,
  [switch]$TestShell,
  [switch]$TestUpdate,
  [string]$SignCertificateThumbprint = ''
)
$ErrorActionPreference = 'Stop'
if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) { throw 'Run this build on Windows with Visual Studio C++ and Windows SDK installed.' }
if ($TestShell -and -not $TestInstall) { throw 'Explorer selection verification requires -TestInstall.' }
$repositoryRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$desktopRoot = Join-Path $repositoryRoot 'desktop'
$manifest = Join-Path $desktopRoot 'src-tauri\Cargo.toml'
$target = @{ x64 = 'x86_64-pc-windows-msvc'; ARM64 = 'aarch64-pc-windows-msvc' }[$Architecture]
$previousInstallReport = Join-Path $desktopRoot "src-tauri\target\$target\release\bundle\nsis\install-verification.json"
if (Test-Path -LiteralPath $previousInstallReport -PathType Leaf) { Remove-Item -LiteralPath $previousInstallReport -Force }
foreach ($name in @('shell-verification.json','update-verification.json','windows-update-before.png','windows-update-after.png')) {
  $oldUpdateEvidence = Join-Path ([IO.Path]::GetDirectoryName($previousInstallReport)) $name
  if (Test-Path -LiteralPath $oldUpdateEvidence -PathType Leaf) { Remove-Item -LiteralPath $oldUpdateEvidence -Force }
}
$config = Get-Content -LiteralPath (Join-Path $desktopRoot 'src-tauri\tauri.conf.json') -Raw | ConvertFrom-Json
if (-not $config.bundle.windows.nsis.installerHooks) { throw 'Wire the Explorer integration installerHooks in tauri.conf.json before packaging.' }
if ($config.bundle.windows.nsis.installMode -ne 'currentUser') { throw 'The integration currently supports currentUser installers only.' }
if ($RequireSigning -and -not (Test-Path Env:TAURI_SIGNING_PRIVATE_KEY)) { throw 'Provide the updater signing key through the process environment. The script never prints it.' }
$env:CARGO_TARGET_DIR = Join-Path $desktopRoot 'src-tauri\target'

Push-Location $repositoryRoot
try {
  if ((& bun --version).Trim() -ne '1.4.5') { throw 'This project requires Bun 1.4.5.' }
  if (-not $SkipInstall) {
    & bun install --frozen-lockfile
    if ($LASTEXITCODE) { throw 'Bun dependency installation failed.' }
  }
  & rustup target add --toolchain 1.100.0 $target
  if ($LASTEXITCODE) { throw 'Rust 1.100.0 target setup failed.' }
  & (Join-Path $desktopRoot 'integration\windows\build.ps1') -Architecture $Architecture -SignCertificateThumbprint $SignCertificateThumbprint
  & cargo +1.100.0 fmt --manifest-path $manifest --all -- --check
  if ($LASTEXITCODE) { throw 'Desktop Rust formatting check failed.' }
  # Run the protocol crate's own Windows tests, not only its compilation as a desktop dependency.
  & cargo +1.100.0 test --locked -p quick-transfer-lan --target $target
  if ($LASTEXITCODE) { throw 'Windows LAN protocol tests failed.' }
  & cargo +1.100.0 clippy --locked -p quick-transfer-lan --target $target --all-targets -- -D warnings
  if ($LASTEXITCODE) { throw 'Windows LAN protocol Clippy check failed.' }
  & cargo +1.100.0 test --locked --manifest-path $manifest --target $target
  if ($LASTEXITCODE) { throw 'Desktop Rust tests failed.' }
  & cargo +1.100.0 clippy --locked --manifest-path $manifest --target $target --all-targets -- -D warnings
  if ($LASTEXITCODE) { throw 'Desktop Rust Clippy check failed.' }

  Push-Location $desktopRoot
  try {
    # Invoke the locked local Tauri CLI, not an unpinned package fetched by bunx.
    & bun (Join-Path $repositoryRoot 'node_modules\@tauri-apps\cli\tauri.js') build --ci --target $target --bundles nsis
    if ($LASTEXITCODE) { throw 'Tauri NSIS build failed.' }
  } finally { Pop-Location }

  $bundleDirectory = Join-Path $env:CARGO_TARGET_DIR "$target\release\bundle\nsis"
  # A restored Rust cache can contain earlier NSIS versions. Preserve them, but
  # verify and describe only the package built for the current configuration.
  $installerName = $config.productName + '_' + $config.version + '_' + $Architecture.ToLowerInvariant() + '-setup.exe'
  $installers = @(Get-ChildItem -LiteralPath $bundleDirectory -Filter '*.exe' -File | Where-Object { $_.Name -eq $installerName })
  if (-not $installers.Count) { throw 'No NSIS installer was produced.' }
  $artifacts = foreach ($installer in $installers) {
    $signature = "$($installer.FullName).sig"
    if ($RequireSigning -and -not (Test-Path -LiteralPath $signature -PathType Leaf)) { throw 'Missing updater signature for NSIS installer.' }
    [ordered]@{ file = $installer.Name; bytes = $installer.Length; sha256 = (Get-FileHash -LiteralPath $installer.FullName -Algorithm SHA256).Hash.ToLowerInvariant(); signature = $(if (Test-Path -LiteralPath $signature) { [IO.Path]::GetFileName($signature) } else { $null }) }
  }
  $commit = (& git rev-parse HEAD).Trim()
  if ($LASTEXITCODE) { throw 'Cannot determine source commit.' }
  [ordered]@{ schemaVersion = 1; version = $config.version; commit = $commit; target = $target; artifacts = @($artifacts) } |
    ConvertTo-Json -Depth 6 | Set-Content -LiteralPath (Join-Path $bundleDirectory 'build-manifest.json') -Encoding utf8
  $verificationErrors = [Collections.Generic.List[string]]::new()
  if ($TestInstall) {
    if ($installers.Count -ne 1) { throw 'Install smoke requires exactly one installer.' }
    try {
      & (Join-Path $PSScriptRoot 'test-windows-install.ps1') -InstallerPath $installers[0].FullName -Architecture $Architecture -TestShell:$TestShell -ReportPath (Join-Path $bundleDirectory 'install-verification.json')
    } catch { $verificationErrors.Add($_.Exception.Message) }
  }
  if ($TestUpdate) {
    if ($Architecture -ne 'x64' -or $installers.Count -ne 1) { throw 'Update smoke currently requires one x64 installer.' }
    # Each verification owns its preflight and cleanup. Keep independent results.
    try {
      & (Join-Path $PSScriptRoot 'test-windows-update.ps1') -CurrentInstallerPath $installers[0].FullName -ReportPath (Join-Path $bundleDirectory 'update-verification.json')
    } catch { $verificationErrors.Add($_.Exception.Message) }
  }
  if ($verificationErrors.Count) { throw ('Windows verification failed: ' + ($verificationErrors -join '; ')) }
  Write-Host "Windows installer and updater artifacts: $bundleDirectory"
} finally { Pop-Location }
