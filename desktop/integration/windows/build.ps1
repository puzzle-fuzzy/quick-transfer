param(
  [ValidateSet('x64','ARM64','Win32')][string]$Architecture = 'x64',
  [string]$SignCertificateThumbprint = ''
)
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$outputArch = @{ x64 = 'x64'; ARM64 = 'arm64'; Win32 = 'x86' }[$Architecture]
$build = Join-Path $root "build\$outputArch"
$dist = Join-Path $root "dist\$outputArch"
& cmake -S $root -B $build -A $Architecture
if ($LASTEXITCODE) { throw 'Explorer extension CMake configuration failed' }
& cmake --build $build --config Release
if ($LASTEXITCODE) { throw 'Explorer extension build failed' }
New-Item -ItemType Directory -Force $dist | Out-Null
$dll = Join-Path $dist 'quick-transfer-shell.dll'
Copy-Item -LiteralPath (Join-Path $build 'Release\quick-transfer-shell.dll') -Destination $dll -Force
if ($SignCertificateThumbprint) {
  & signtool sign /sha1 $SignCertificateThumbprint /fd SHA256 /tr https://timestamp.digicert.com /td SHA256 $dll
  if ($LASTEXITCODE) { throw 'Explorer extension signing failed' }
}
& (Join-Path $root 'test-classifier.ps1') -DllPath $dll -ReportPath (Join-Path $dist 'selection-verification.json')
Get-FileHash -LiteralPath $dll -Algorithm SHA256
