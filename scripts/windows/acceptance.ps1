# Never exercise shortcuts, desktop focus, the clipboard or setup on a personal machine.
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:RUNNER_OS -ne 'Windows') {
    throw 'Requires a disposable GitHub-hosted Windows runner'
}
$dir = "$env:LOCALAPPDATA\Programs\Lasso"
$app = "$dir\Lasso.exe"
$settings = "$env:APPDATA\Lasso\windows.json"
$key = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Lasso'
$version = (Get-Content package.json -Raw | ConvertFrom-Json).version
$setup = (Resolve-Path "release/Lasso-$version-windows-x64-setup.exe").Path
if ((Test-Path $dir) -or (Test-Path $key) -or (Test-Path $settings)) { throw 'Expected clean runner' }
function Invoke-Setup($exe) {
    $proc = Start-Process -FilePath $exe -ArgumentList '/S' -PassThru -Wait
    if ($proc.ExitCode -ne 0) { throw "Setup exited with $($proc.ExitCode)" }
}
function Start-Lasso {
    $env:NODE_DEBUG = 'lasso-selection'
    $process = Start-Process $app -RedirectStandardError "$PWD/outputs/desktop.log" -PassThru
    Start-Sleep -Seconds 4
    if ($process.HasExited -or !(Test-Path $settings)) { throw 'Lasso failed to start' }
    return $process
}
function Stop-Lasso($process) {
    if ($process.HasExited) { throw 'Lasso exited unexpectedly' }
    taskkill /pid $process.Id /T /F | Out-Host
    $process.WaitForExit()
    Get-Content outputs/desktop.log | Where-Object { $_ -match 'lasso-selection|error' } | Write-Host
}
Invoke-Setup (Resolve-Path 'release/Lasso-0.0.1-windows-x64-setup.exe').Path
if ((Get-ItemProperty $key).DisplayVersion -ne '0.0.1') { throw 'Installation not registered' }
$first = Start-Lasso
if (!(Get-Process SelectionGuard -ErrorAction SilentlyContinue)) { throw 'Selection guard failed to start' }
$desktopError = $null
try { & "$PSScriptRoot/desktop.ps1" } catch { $desktopError = $_ } finally { Stop-Lasso $first }
@{selection=$false; shortcut='Ctrl+Shift+4'} | ConvertTo-Json | Set-Content $settings -Encoding ascii
Invoke-Setup $setup
if ((Get-ItemProperty $key).DisplayVersion -ne $version -or (Get-Item $app).VersionInfo.ProductVersion -notlike "$version*") {
    throw 'Installed application was not updated'
}
$second = Start-Lasso
$prefs = Get-Content $settings -Raw | ConvertFrom-Json
if ($prefs.selection -ne $false -or $prefs.shortcut -ne 'Ctrl+Shift+4' -or (Get-Process SelectionGuard -ErrorAction SilentlyContinue)) {
    throw 'Selection or hotkey preference lost'
}
Stop-Lasso $second
Invoke-Setup "$dir\Uninstall.exe"
if ((Test-Path $app) -or (Test-Path $key)) { throw 'Uninstall incomplete' }
Write-Host "Preferences survived upgrade and uninstall succeeded"
if ($desktopError) { throw $desktopError }
