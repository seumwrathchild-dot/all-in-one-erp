param(
  [string]$Version = "1.1.0",
  [int]$VersionCode = 2,
  [switch]$PublishGitHub
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$jdkDir = Join-Path $root "portal\bin\jdk17"
$gradleBin = Join-Path $root "portal\bin\gradle-8.10.2\bin\gradle.bat"
$sdkDir = Join-Path $env:LOCALAPPDATA "Android\Sdk"
$apkDir = Join-Path $root "portal\data\apk"
$keystore = Join-Path $root "portal\data\android-release.jks"

if (-not (Test-Path "$jdkDir\bin\java.exe")) { throw "JDK 17 not found at $jdkDir" }
if (-not (Test-Path $gradleBin)) { throw "Gradle 8.10.2 not found at $gradleBin" }

$env:JAVA_HOME = $jdkDir
$env:ANDROID_HOME = $sdkDir
$env:ANDROID_SDK_ROOT = $sdkDir
$env:PATH = "$jdkDir\bin;$env:PATH"

New-Item -ItemType Directory -Force -Path $apkDir | Out-Null
if (-not (Test-Path $keystore)) {
  Write-Host "Generating persistent release keystore..."
  & "$jdkDir\bin\keytool.exe" -genkeypair -v -keystore $keystore -storepass "waltonerp2026" -keypass "waltonerp2026" -alias "waltonerp" -keyalg RSA -keysize 2048 -validity 10000 -dname "CN=Walton ERP,O=Walton,C=BD" | Out-Null
}

[System.IO.File]::WriteAllText((Join-Path $PSScriptRoot "local.properties"), ("sdk.dir=" + ($sdkDir -replace '\\', '/')), [System.Text.Encoding]::ASCII)

# Update version in app/build.gradle (UTF-8 without BOM)
$gradleFile = Join-Path $PSScriptRoot "app\build.gradle"
$content = [System.IO.File]::ReadAllText($gradleFile)
$content = $content -replace 'versionCode\s+\d+', "versionCode $VersionCode"
$content = $content -replace 'versionName\s+"[^"]+"', "versionName `"$Version`""
[System.IO.File]::WriteAllText($gradleFile, $content, [System.Text.UTF8Encoding]::new($false))

Push-Location $PSScriptRoot
try {
  & $gradleBin assembleErpRelease assemblePulseRelease --no-daemon
  if ($LASTEXITCODE -ne 0) { throw "Gradle assembleErpRelease/assemblePulseRelease failed." }
} finally {
  Pop-Location
}

$erpBuilt = Join-Path $PSScriptRoot "app\build\outputs\apk\erp\release\app-erp-release.apk"
$pulseBuilt = Join-Path $PSScriptRoot "app\build\outputs\apk\pulse\release\app-pulse-release.apk"
if (-not (Test-Path $erpBuilt)) { throw "Built ERP APK not found at $erpBuilt" }
if (-not (Test-Path $pulseBuilt)) { throw "Built Pulse APK not found at $pulseBuilt" }

$erpVerName = "WaltonERP-v$Version.apk"
$erpVerPath = Join-Path $apkDir $erpVerName
$erpLatestPath = Join-Path $apkDir "WaltonERP-latest.apk"
Copy-Item $erpBuilt $erpVerPath -Force
Copy-Item $erpBuilt $erpLatestPath -Force

$pulseVerName = "PulseAI-v$Version.apk"
$pulseVerPath = Join-Path $apkDir $pulseVerName
$pulseLatestPath = Join-Path $apkDir "PulseAI-latest.apk"
Copy-Item $pulseBuilt $pulseVerPath -Force
Copy-Item $pulseBuilt $pulseLatestPath -Force

$meta = @{
  version = $Version
  versionCode = $VersionCode
  fileName = $erpVerName
  pulseFileName = $pulseVerName
  updatedAt = (Get-Date).ToUniversalTime().ToString("o")
  githubReleaseUrl = "https://github.com/seumwrathchild-dot/all-in-one-erp/releases/latest"
}
[System.IO.File]::WriteAllText((Join-Path $apkDir "version.json"), ($meta | ConvertTo-Json -Depth 3), [System.Text.UTF8Encoding]::new($false))

Write-Host "ERP APK READY: $erpVerPath ($((Get-Item $erpVerPath).Length) bytes)"
Write-Host "PULSE APK READY: $pulseVerPath ($((Get-Item $pulseVerPath).Length) bytes)"

if ($PublishGitHub) {
  Write-Host "Publishing GitHub Release v$Version..."
  gh release create "v$Version" $erpVerPath $pulseVerPath --title "Walton All-in-One ERP & Pulse AI v$Version" --notes "Release v${Version}: Separate Walton ERP & Pulse AI Android APKs with push device-approval pairing, Cisco VPN interactive fix + auto-VPN, Mail/WhatsApp split views, and agentic Pulse AI with portal + Google Drive tools."
}
