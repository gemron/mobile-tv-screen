param(
    [switch]$SkipFFmpeg,
    [switch]$ResolveFFmpegCache,
    [ValidatePattern('^[0-9a-f]{64}$')][string]$FFmpegCacheKey
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$projectRoot = Split-Path -Parent $PSScriptRoot
$toolsRoot = Join-Path $projectRoot 'build\tools'
$mediaWork = Join-Path $projectRoot 'build\media-build'
$cacheInputs = Join-Path $mediaWork 'ffmpeg-cache-inputs.txt'
$cacheRoot = Join-Path $mediaWork 'ffmpeg-cache'
$recipe = Join-Path $PSScriptRoot 'build-ffmpeg.sh'
$artifactScript = Join-Path $PSScriptRoot 'ffmpeg-artifact.ps1'
$mediaVersion = (Select-String -LiteralPath $recipe -Pattern '^version=([0-9]+\.[0-9]+\.[0-9]+)$').Matches.Groups[1].Value
$mediaRoot = Join-Path $toolsRoot "ffmpeg-$mediaVersion-mobiletv"
$msysChecksum = 'AD336CCCFDA47758B5E15CDA993FBBA421115CB0B126697DAEF1EE4DFE37209F'
$mediaPackages = 'make nasm mingw-w64-ucrt-x86_64-{gcc,pkgconf,libass,libx264,x265,dav1d,zlib,xz,bzip2}'
New-Item -ItemType Directory -Force -Path $toolsRoot | Out-Null

function Get-VerifiedDownload([string]$Url, [string]$FileName, [string]$Checksum) {
    $destination = Join-Path $toolsRoot $FileName
    if (-not (Test-Path -LiteralPath $destination)) {
        Write-Host "Downloading $FileName ..."
        Invoke-WebRequest -Uri $Url -OutFile $destination -UseBasicParsing -TimeoutSec 180
    }
    if ((Get-FileHash -LiteralPath $destination -Algorithm SHA256).Hash -ne $Checksum) {
        throw "Checksum mismatch for $FileName. The existing file was retained for inspection."
    }
    return $destination
}

function Initialize-Msys2 {
    $bash = Join-Path $mediaWork 'msys64\usr\bin\bash.exe'
    if (-not (Test-Path -LiteralPath $bash)) {
        $archive = Get-VerifiedDownload 'https://repo.msys2.org/distrib/x86_64/msys2-base-x86_64-20260927.sfx.exe' 'msys2-base-x86_64-20260927.sfx.exe' $msysChecksum
        New-Item -ItemType Directory -Force -Path $mediaWork | Out-Null
        & $archive -y "-o$mediaWork" | Out-Host
        if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $bash)) { throw 'MSYS2 extraction failed.' }
    }
    $env:MSYSTEM = 'UCRT64'
    return $bash
}

if ($ResolveFFmpegCache) {
    $bash = Initialize-Msys2
    & $bash -lc 'pacman -Sy --noprogressbar --noconfirm' | Out-Host
    if ($LASTEXITCODE -ne 0) { throw 'MSYS2 package database refresh failed.' }
    $installed = @(& $bash -lc 'pacman -Q')
    if ($LASTEXITCODE -ne 0 -or -not $installed) { throw 'Unable to read the MSYS2 base package versions.' }
    # Use the same database and package selection for the subsequent install.
    $planned = @(& $bash -lc "pacman -Sp --needed --noconfirm --print-format '%n %v %h' $mediaPackages")
    if ($LASTEXITCODE -ne 0) { throw 'Unable to resolve the FFmpeg build dependencies.' }
    $lines = @(
        "FFmpeg $mediaVersion / Windows x64 UCRT64"
        "MSYS2 archive $msysChecksum"
        "Recipe $((Get-FileHash -LiteralPath $recipe -Algorithm SHA256).Hash)"
        "Preparation $((Get-FileHash -LiteralPath $PSCommandPath -Algorithm SHA256).Hash)"
        "Artifact verification $((Get-FileHash -LiteralPath $artifactScript -Algorithm SHA256).Hash)"
        'Installed MSYS2 packages'
        $installed | Sort-Object -CaseSensitive
        'Resolved installations and package SHA-256'
        $planned | Sort-Object -CaseSensitive
    )
    [IO.File]::WriteAllLines($cacheInputs, [string[]]$lines, [Text.UTF8Encoding]::new($false))
    $key = (Get-FileHash -LiteralPath $cacheInputs -Algorithm SHA256).Hash.ToLowerInvariant()
    Write-Host "Resolved FFmpeg cache key: $key"
    if ($env:GITHUB_OUTPUT) {
        "cache_key=$key", "cache_name=MobileTV-ffmpeg-win-x64-$key", "media_path=build/tools/ffmpeg-$mediaVersion-mobiletv" |
            Add-Content -LiteralPath $env:GITHUB_OUTPUT -Encoding UTF8
    }
    return
}

$innoInstaller = Get-VerifiedDownload 'https://github.com/jrsoftware/issrc/releases/download/is-7_1_1/innosetup-7.1.1-x64.exe' 'innosetup-7.1.1-x64.exe' '8A5A6711C3766A6E5FB74F280BA0E3551E719CE94538D901FDBD1F8F9920B3F0'
$innoRoot = Join-Path $toolsRoot 'inno'
$compiler = Join-Path $innoRoot 'ISCC.exe'
if (-not (Test-Path -LiteralPath $compiler)) {
    $setupProcess = Start-Process -FilePath $innoInstaller -ArgumentList @('/PORTABLE=1', '/CURRENTUSER', '/VERYSILENT', '/SUPPRESSMSGBOXES', '/SP-', '/NORESTART', ('/DIR="' + $innoRoot + '"')) -WindowStyle Hidden -Wait -PassThru
    if ($setupProcess.ExitCode -ne 0 -or -not (Test-Path -LiteralPath $compiler)) { throw 'Inno Setup preparation failed.' }
}
$env:ISCC_PATH = $compiler
if (-not $SkipFFmpeg) {
    $builtRecipe = Join-Path $mediaRoot 'licenses\build-ffmpeg.sh'
    $prepared = (Test-Path -LiteralPath (Join-Path $mediaRoot 'runtime-files.txt')) -and
        (Test-Path -LiteralPath $builtRecipe) -and
        ((Get-FileHash -LiteralPath $builtRecipe).Hash -eq (Get-FileHash -LiteralPath $recipe).Hash)
    if ($FFmpegCacheKey) {
        if ((Get-FileHash -LiteralPath $cacheInputs -Algorithm SHA256).Hash -ne $FFmpegCacheKey) {
            throw 'FFmpeg build inputs changed after resolving the cache key.'
        }
        . $artifactScript
        $prepared = $false
        if (Test-Path -LiteralPath $cacheRoot) {
            try {
                Assert-FFmpegArtifact $cacheRoot $FFmpegCacheKey $recipe $mediaVersion
                $mediaRoot = $cacheRoot
                $prepared = $true
                Write-Host 'Reusing the verified FFmpeg artifact.'
            } catch {
                Write-Warning "FFmpeg artifact verification failed. Rebuilding. $($_.Exception.Message)"
            }
        }
    }
    if (-not $prepared) {
        $bash = Initialize-Msys2
        $install = if ($FFmpegCacheKey) { '-S' } else { '-Sy' }
        & $bash -lc "pacman $install --needed --noconfirm $mediaPackages"
        if ($LASTEXITCODE -ne 0) { throw 'MSYS2 build dependencies failed.' }
        & $bash --login ($recipe.Replace('\','/'))
        if ($LASTEXITCODE -ne 0) { throw 'Shared FFmpeg build failed.' }
        if ($FFmpegCacheKey) {
            Copy-Item -LiteralPath $cacheInputs -Destination (Join-Path $mediaRoot 'licenses\build-dependencies.txt')
            Write-FFmpegArtifactManifest $mediaRoot $FFmpegCacheKey
            Assert-FFmpegArtifact $mediaRoot $FFmpegCacheKey $recipe $mediaVersion
            if ($env:GITHUB_OUTPUT) { 'ffmpeg_built=true' | Add-Content -LiteralPath $env:GITHUB_OUTPUT -Encoding UTF8 }
        }
    }
    $ffmpeg = Join-Path $mediaRoot 'bin\ffmpeg.exe'
    $env:FFMPEG_PATH = $ffmpeg
    $env:PATH = (Split-Path -Parent $ffmpeg) + ';' + $env:PATH
    if ($env:GITHUB_PATH) { Add-Content -LiteralPath $env:GITHUB_PATH -Value (Split-Path -Parent $ffmpeg) -Encoding utf8 }
    if ($env:GITHUB_ENV) { Add-Content -LiteralPath $env:GITHUB_ENV -Value ('FFMPEG_PATH=' + $ffmpeg) -Encoding utf8 }
}
if ($env:GITHUB_ENV) { Add-Content -LiteralPath $env:GITHUB_ENV -Value ('ISCC_PATH=' + $compiler) -Encoding utf8 }
Write-Host "Inno Setup compiler: $compiler"
if ($env:FFMPEG_PATH) { Write-Host "FFmpeg: $env:FFMPEG_PATH" }
