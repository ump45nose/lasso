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
  [StructLayout(LayoutKind.Sequential)]
  public struct Rect { public int Left,Top,Right,Bottom; }
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr FindWindowEx(IntPtr parent, IntPtr prev, string name, string title);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr hwnd, System.Text.StringBuilder name, int count);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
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
    if ($focus -ne [Input]::GetForegroundWindow() -or [Windows.Forms.Clipboard]::GetText() -ne 'untouched') {
        throw 'Automatic selection changed focus or clipboard'
    }
    Move-To 445 ($coords.text.Y - 40)
    Start-Sleep -Milliseconds 300
    [Input]::mouse_event(2,0,0,0,[UIntPtr]::Zero)
    Start-Sleep -Milliseconds 100
    [Input]::mouse_event(4,0,0,0,[UIntPtr]::Zero)
    Start-Sleep -Milliseconds 600
    $copied = [Windows.Forms.Clipboard]::GetText()
    Save-Evidence 'after-click'
    Write-Host "Selection copied: $($copied -eq 'Lasso acceptance')"
    [Windows.Forms.SendKeys]::SendWait('^%a')
    Start-Sleep -Seconds 3
    Drag 70 110 610 380
    Start-Sleep -Seconds 2
    Save-Evidence 'region'
    Move-To 329 414
    [Input]::mouse_event(2,0,0,0,[UIntPtr]::Zero)
    Start-Sleep -Milliseconds 100
    [Input]::mouse_event(4,0,0,0,[UIntPtr]::Zero)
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
    $class = [Text.StringBuilder]::new(64)
    $limit = [DateTime]::UtcNow.AddSeconds(20)
    do {
        Start-Sleep -Milliseconds 250
        [void][Input]::GetClassName([Input]::GetForegroundWindow(), $class, 64)
    } until ($class.ToString() -eq '#32770' -or [DateTime]::UtcNow -gt $limit)
    Start-Sleep -Milliseconds 800
    Save-Evidence 'save-dialog'
    if ($class.ToString() -ne '#32770') { throw "Expected Save dialog, found $class" }
    $path = "$PWD\outputs\annotated.png"
    [Windows.Forms.Clipboard]::SetText($path)
    [Windows.Forms.SendKeys]::SendWait('^a')
    [Windows.Forms.SendKeys]::SendWait('^v')
    [Windows.Forms.SendKeys]::SendWait('{ENTER}')
    $limit = [DateTime]::UtcNow.AddSeconds(15)
    while (!(Test-Path $path) -or !(Get-Item $path).Length) {
        if ([DateTime]::UtcNow -gt $limit) { throw 'Save dialog failed to create the PNG' }
        Start-Sleep -Milliseconds 200
    }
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

# Exercise a real browser document and native editor, using only local fixtures.
# Locate the text in screen coordinates so system chrome, fonts and DPI may vary.
function Check-Selection($name, $exe, $arguments) {
    if (!(Test-Path $exe)) { Write-Warning "$name not installed"; return }
    $proc = Start-Process $exe -ArgumentList $arguments -PassThru
    try {
        Start-Sleep -Seconds 8
        Save-Evidence "$name-start"
        if ($name -eq 'Notepad') {
            $edit = [Input]::FindWindowEx([Input]::GetForegroundWindow(), [IntPtr]::Zero, 'Edit', $null)
            $rect = [Input+Rect]::new()
            if (!$edit -or ![Input]::GetWindowRect($edit, [ref]$rect)) {
                Write-Warning 'Notepad classic edit control unavailable'
                return
            }
            $x = $rect.Left + 1
            $y = $rect.Top + 10
        } else {
            # The page paints a solid marker at the first glyph. Locate it
            # independently of accessibility support in the browser.
            $pic = [Drawing.Bitmap]::new("$PWD/outputs/$name-start.png")
            $x = 0
            try {
                :rows for ($j=60; $j -lt 570; $j+=4) {
                    for ($i=20; $i -lt 700; $i+=5) {
                        if ($pic.GetPixel($i,$j).Name -ne 'ff84cebc') { continue }
                        while ($i -gt 0 -and $pic.GetPixel($i-1,$j).Name -eq 'ff84cebc') { $i-- }
                        $x = $i
                        $y = $j+30
                        break rows
                    }
                }
            } finally { $pic.Dispose() }
            if (!$x) { Write-Warning "$name did not load the test page"; return }
        }
        $width = 110
        [Windows.Forms.Clipboard]::SetText('untouched')
        Drag ($x+1) $y ($x+$width-1) $y
        $focus = [Input]::GetForegroundWindow()
        Start-Sleep -Seconds 2
        Save-Evidence $name
        if ($focus -ne [Input]::GetForegroundWindow() -or [Windows.Forms.Clipboard]::GetText() -ne 'untouched') {
            throw "$name selection changed focus or clipboard"
        }
        $cy = if ($y -ge 60) { $y - 40 } else { $y + 40 }
        Move-To ($x+$width+10) $cy
        [Input]::mouse_event(2,0,0,0,[UIntPtr]::Zero)
        Start-Sleep -Milliseconds 100
        [Input]::mouse_event(4,0,0,0,[UIntPtr]::Zero)
        Start-Sleep -Milliseconds 600
        $ok = [Windows.Forms.Clipboard]::GetText() -eq 'Lasso'
        Write-Host "$name selection copied: $ok"
        if (!$ok) { $script:failures += $name }
    } finally {
        if (!$proc.HasExited) { $proc.Kill($true) }
    }
}
$script:failures = @()
$doc = "$PWD\outputs\fixture.html"
'<meta charset="utf-8"><title>Lasso</title><body style="padding:125px;font:32px Arial"><div style="background:#84cebc;line-height:64px">Lasso</div></body>' | Set-Content $doc
$url = ([uri]$doc).AbsoluteUri
foreach ($browser in @(
    @{name='Chrome'; exe="$env:ProgramFiles\Google\Chrome\Application\chrome.exe"},
    @{name='Edge'; exe="${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe"}
)) {
    $profile = "$PWD\outputs\$($browser.name)-profile"
    Check-Selection $browser.name $browser.exe "--user-data-dir=`"$profile`" --no-first-run --no-default-browser-check --disable-background-networking --app=$url --window-position=0,0 --window-size=820,620"
}
'Lasso' | Set-Content -NoNewline "$PWD\outputs\fixture.txt"
Check-Selection 'Notepad' "$env:WINDIR\System32\notepad.exe" "$PWD\outputs\fixture.txt"
if ($script:failures.Count) { throw "Selection failed in $script:failures" }
