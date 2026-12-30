# This file may only run on a disposable VM, never on a developer desktop.
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:RUNNER_OS -ne 'Windows') {
    throw 'Requires a disposable GitHub-hosted Windows runner'
}
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class Input {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint button, int x, int y, int data, UIntPtr extra);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
}
'@
function Move-To($x,$y) {
    if (![Input]::SetCursorPos($x,$y)) { throw 'Interactive desktop unavailable' }
    Start-Sleep -Milliseconds 120
}
function Drag($x,$y,$endX,$endY) {
    Move-To $x $y
    [Input]::mouse_event(2,0,0,0,[UIntPtr]::Zero)
    try {
        Move-To (($x+$endX)/2) (($y+$endY)/2)
        Move-To $endX $endY
    } finally { [Input]::mouse_event(4,0,0,0,[UIntPtr]::Zero) }
}
function Save-Evidence($name) {
    $pic = [Drawing.Bitmap]::new(800,600)
    $canvas = [Drawing.Graphics]::FromImage($pic)
    $canvas.CopyFromScreen(0,0,0,0,$pic.Size)
    $pic.Save("$PWD\outputs\$name.png", [Drawing.Imaging.ImageFormat]::Png)
    $canvas.Dispose()
    $pic.Dispose()
}
# Give the focused control its own UI thread so UI Automation can query it.
$fixture = @'
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework
$form = [Windows.Window]::new()
$form.WindowStyle = 'None'
$form.ResizeMode = 'NoResize'
$form.WindowStartupLocation = 'Manual'
$form.Left = 0
$form.Top = 0
$form.Width = 820
$form.Height = 620
$panel = [Windows.Controls.Canvas]::new()
$form.Content = $panel
$box = [Windows.Controls.TextBox]::new()
$box.FontSize = 25
$box.Width = 640
$box.Height = 42
$box.Text = 'Lasso acceptance'
$password = [Windows.Controls.PasswordBox]::new()
$password.Width = 640
$password.Height = 42
$password.Password = 'test-only'
foreach ($control in $box,$password) {
    $panel.Children.Add($control)
    [Windows.Controls.Canvas]::SetLeft($control,60)
}
[Windows.Controls.Canvas]::SetTop($box,160)
[Windows.Controls.Canvas]::SetTop($password,260)
$form.Add_ContentRendered({
    $form.Activate()
    $box.Focus()
    $box.Select(0,0)
    $textPoint = $box.PointToScreen([Windows.Point]::new(4,20))
    $passwordPoint = $password.PointToScreen([Windows.Point]::new(4,20))
    @{text=$textPoint;password=$passwordPoint} | ConvertTo-Json | Set-Content "$PWD/outputs/fixture.ready"
})
$form.ShowDialog()
'@
$encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($fixture))
$hostProcess = Start-Process powershell.exe -ArgumentList "-NoProfile -STA -EncodedCommand $encoded" -WindowStyle Hidden -RedirectStandardError "$PWD/outputs/fixture-error.log" -PassThru
try {
    $limit = [DateTime]::UtcNow.AddSeconds(25)
    while (!(Test-Path outputs/fixture.ready)) {
        if ($hostProcess.HasExited -or [DateTime]::UtcNow -gt $limit) {
            Get-Content outputs/fixture-error.log | Select-Object -Last 4
            throw 'WPF test window was not ready'
        }
        Start-Sleep -Milliseconds 200
    }
    Start-Sleep -Milliseconds 500
    [Windows.Forms.Clipboard]::SetText('untouched')
    $coords = Get-Content outputs/fixture.ready -Raw | ConvertFrom-Json
    Drag $coords.password.X $coords.password.Y 430 $coords.password.Y
    Start-Sleep -Milliseconds 600
    $decision = 1 | & "$env:LOCALAPPDATA/Programs/Lasso/resources/app/dist/SelectionGuard.exe"
    Save-Evidence 'password'
    Write-Host "Password guard: [$decision]"
    Drag $coords.text.X $coords.text.Y 430 $coords.text.Y
    $focus = [Input]::GetForegroundWindow()
    Start-Sleep -Seconds 3
    Save-Evidence 'selection'
    $check = @'
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
$e = [Windows.Automation.AutomationElement]::FocusedElement
$pattern = $e.GetCurrentPattern([Windows.Automation.TextPattern]::Pattern)
$selected = $pattern.GetSelection()[0].GetText(-1)
Write-Host "UI Automation selection: $($selected -eq 'Lasso acceptance'), length $($selected.Length), password: $($e.Current.IsPassword)"
'@
    powershell.exe -NoProfile -EncodedCommand ([Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($check)))
    1 | & "$env:LOCALAPPDATA/Programs/Lasso/resources/app/dist/SelectionGuard.exe"
    if ($focus -ne [Input]::GetForegroundWindow() -or [Windows.Forms.Clipboard]::GetText() -ne 'untouched') {
        throw 'Automatic selection changed focus or clipboard'
    }
    Move-To 445 ($coords.text.Y - 40)
    Start-Sleep -Milliseconds 300
    [Input]::mouse_event(2,0,0,0,[UIntPtr]::Zero)
    [Input]::mouse_event(4,0,0,0,[UIntPtr]::Zero)
    Start-Sleep -Milliseconds 600
    $copied = [Windows.Forms.Clipboard]::GetText()
    Write-Host "Selection copied: $($copied -eq 'Lasso acceptance')"
    [Windows.Forms.SendKeys]::SendWait('^%a')
    Start-Sleep -Seconds 3
    Drag 70 110 610 380
    Start-Sleep -Seconds 2
    Save-Evidence 'region'
    [Windows.Forms.SendKeys]::SendWait('^c')
    Start-Sleep -Seconds 1
    $image = [Windows.Forms.Clipboard]::GetImage()
    if (!$image -or $image.Width -ne 540 -or $image.Height -ne 270) {
        throw "Wrong image dimensions $($image.Width)x$($image.Height)"
    }
    Write-Host "Region copied: $($image.Width)x$($image.Height)"
    $image.Dispose()
    [Windows.Forms.SendKeys]::SendWait('^%a')
    Start-Sleep -Seconds 2
    Drag 70 110 610 380
    Start-Sleep -Seconds 2
    [Windows.Forms.SendKeys]::SendWait('r')
    Drag 130 150 370 200
    [Windows.Forms.SendKeys]::SendWait('^s')
    Start-Sleep -Seconds 2
    $path = "$PWD\outputs\annotated.png"
    [Windows.Forms.Clipboard]::SetText($path)
    [Windows.Forms.SendKeys]::SendWait('^a')
    [Windows.Forms.SendKeys]::SendWait('^v')
    [Windows.Forms.SendKeys]::SendWait('{ENTER}')
    Start-Sleep -Seconds 2
    $saved = [Drawing.Bitmap]::new($path)
    try {
        if ($saved.Width -ne 540 -or $saved.Height -ne 270) { throw 'Wrong dimensions in saved PNG' }
        Write-Host 'Saved annotated PNG'
    } finally { $saved.Dispose() }
    if ($decision -ne '1 deny') { throw 'Password field was not excluded' }
    if ($copied -ne 'Lasso acceptance') { throw 'Selected text did not reach clipboard on click' }
} finally {
    if (!$hostProcess.HasExited) { $hostProcess.Kill() }
}
