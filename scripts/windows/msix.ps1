# Packaging compatibility check only. Replace the development identity with
# Partner Center's reserved identity before submitting to the Store.
$ErrorActionPreference = 'Stop'
$makeappx = Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits\10\bin\*\x64\makeappx.exe" |
    Sort-Object FullName -Descending | Select-Object -First 1
if (!$makeappx) { throw 'Windows SDK MakeAppx.exe not found' }
$version = (Get-Content package.json -Raw | ConvertFrom-Json).version
$source = (Resolve-Path release/Lasso-win32-x64).Path
$stage = New-Item -ItemType Directory -Force outputs/msix
$manifest = Join-Path $stage.FullName AppxManifest.xml
@"
<?xml version="1.0" encoding="utf-8"?>
<Package xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10"
 xmlns:uap="http://schemas.microsoft.com/appx/manifest/uap/windows10"
 xmlns:rescap="http://schemas.microsoft.com/appx/manifest/foundation/windows10/restrictedcapabilities"
 IgnorableNamespaces="uap rescap">
  <Identity Name="Lasso.Development" ProcessorArchitecture="x64" Publisher="CN=Lasso Development" Version="$version.0" />
  <Properties>
    <DisplayName>Lasso</DisplayName><PublisherDisplayName>Lasso Development</PublisherDisplayName>
    <Logo>Assets\StoreLogo.png</Logo>
  </Properties>
  <Dependencies><TargetDeviceFamily Name="Windows.Desktop" MinVersion="10.0.22000.0" MaxVersionTested="10.0.26100.0" /></Dependencies>
  <Resources><Resource Language="zh-CN" /></Resources>
  <Applications>
    <Application Id="Lasso" Executable="Lasso.exe" EntryPoint="Windows.FullTrustApplication">
      <uap:VisualElements DisplayName="Lasso" Description="Lasso" BackgroundColor="transparent"
        Square44x44Logo="Assets\Square44.png" Square150x150Logo="Assets\Square150.png" />
    </Application>
  </Applications>
  <Capabilities><rescap:Capability Name="runFullTrust" /></Capabilities>
</Package>
"@ | Set-Content $manifest -Encoding utf8
$mapping = Join-Path $stage.FullName files.txt
@('[Files]', ('"{0}" "AppxManifest.xml"' -f $manifest)) | Set-Content $mapping -Encoding utf8
Get-ChildItem -LiteralPath $source -Recurse -File | ForEach-Object {
    '"{0}" "{1}"' -f $_.FullName, $_.FullName.Substring($source.Length + 1)
} | Add-Content $mapping -Encoding utf8
Add-Type -AssemblyName System.Drawing
$icon = [Drawing.Image]::FromFile((Resolve-Path assets/lasso-icon.png).Path)
foreach ($size in 44,50,150) {
    $name = if ($size -eq 50) { 'StoreLogo' } else { "Square$size" }
    $path = Join-Path $stage.FullName "$name.png"
    $image = [Drawing.Bitmap]::new($icon, $size, $size)
    $image.Save($path, [Drawing.Imaging.ImageFormat]::Png)
    $image.Dispose()
    '"{0}" "Assets\{1}.png"' -f $path, $name | Add-Content $mapping -Encoding utf8
}
$icon.Dispose()
& $makeappx.FullName pack /o /nc /f $mapping /p "outputs/msix/Lasso-$version-development.msix"
if ($LASTEXITCODE) { throw 'MSIX packaging validation failed' }
