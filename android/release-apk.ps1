param(
  [string]$Version = "1.0.0",
  [int]$VersionCode = 1,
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

Set-Content -Path (Join-Path $PSScriptRoot "local.properties") -Value ("sdk.dir=" + ($sdkDir -replace '\\', '/')) -Encoding ASCII

# Update version in app/build.gradle
$gradleFile = Join-Path $PSScriptRoot "app\build.gradle"
$content = Get-Content $gradleFile -Raw
$content = $content -replace 'versionCode\s+\d+', "versionCode $VersionCode"
$content = $content -replace 'versionName\s+"[^"]+"', "versionName `"$Version`""
[System.IO.File]::WriteAllText($gradleFile, $content, [System.Text.UTF8Encoding]::new($false))

Push-Location $PSScriptRoot
try {
  & $gradleBin assembleRelease --no-daemon
  if ($LASTEXITCODE -ne 0) { throw "Gradle assembleRelease failed." }
} finally {
  Pop-Location
}

$builtApk = Join-Path $PSScriptRoot "app\build\outputs\apk\release\app-release.apk"
if (-not (Test-Path $builtApk)) { throw "Built APK not found at $builtApk" }

$verName = "WaltonERP-v$Version.apk"
$verPath = Join-Path $apkDir $verName
$latestPath = Join-Path $apkDir "WaltonERP-latest.apk"
Copy-Item $builtApk $verPath -Force
Copy-Item $builtApk $latestPath -Force

$meta = @{
  version = $Version
  versionCode = $VersionCode
  fileName = $verName
  updatedAt = (Get-Date).ToUniversalTime().ToString("o")
  githubReleaseUrl = "https://github.com/seumwrathchild-dot/all-in-one-erp/releases/latest"
}
[System.IO.File]::WriteAllText((Join-Path $apkDir "version.json"), ($meta | ConvertTo-Json -Depth 3), [System.Text.UTF8Encoding]::new($false))

Write-Host "APK READY: $verPath ($((Get-Item $verPath).Length) bytes)"

if ($PublishGitHub) {
  Write-Host "Publishing GitHub Release v$Version..."
  gh release create "v$Version" $verPath --title "Walton All-in-One ERP v$Version" --notes "Android app release v$Version with in-app GitHub auto-update."
}
