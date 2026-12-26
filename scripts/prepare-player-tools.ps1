# Pinned Windows playback dependencies. Kept separate from the FFmpeg cache key.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$root = Split-Path -Parent $PSScriptRoot
$cache = Join-Path $root 'build\cache'
$tools = Join-Path $root 'build\tools'
New-Item -ItemType Directory -Force -Path $cache, $tools | Out-Null

function Get-PlayerArchive([string]$Url, [string]$Checksum) {
    $file = Join-Path $cache ($Url.Split('/')[-1])
    if (-not (Test-Path -LiteralPath $file)) {
        Invoke-WebRequest -Uri $Url -OutFile $file -UseBasicParsing -TimeoutSec 300
    }
    if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $Checksum) {
        throw "Invalid archive checksum: $file"
    }
    return $file
}

$mpvArchive = Get-PlayerArchive 'https://github.com/shinchiro/mpv-winbuild-cmake/releases/download/20261210/mpv-x86_64-20261210-git-afd386480c.7z' 'F91B579ECBBF620C7DCD4DE100E5A79589FB5EA224E9D2E95C78C792D5EEA63A'
$goArchive = Get-PlayerArchive 'https://go.dev/dl/go1.27.5.windows-amd64.zip' 'D32FAC0B088B92C35DF5C230FD5E8A71F3B68C5196C5C53DD349CBCB989E1847'
$mpvRoot = Join-Path $tools 'mpv-x86_64-20261210'
$goRoot = Join-Path $tools 'go-1.27.5'
New-Item -ItemType Directory -Force -Path $mpvRoot, $goRoot | Out-Null
$mpv = Join-Path $mpvRoot 'mpv.exe'
$go = Join-Path $goRoot 'bin\go.exe'
if (-not (Test-Path -LiteralPath $mpv)) {
    # Windows Server 2022 ships a tar.exe without LZMA support.
    $sevenZip = Join-Path $env:ProgramFiles '7-Zip\7z.exe'
    if (-not (Test-Path -LiteralPath $sevenZip)) {
        $sevenZip = (Get-Command 7z.exe -ErrorAction SilentlyContinue).Source
    }
    if ($sevenZip) {
        & $sevenZip x -y "-o$mpvRoot" $mpvArchive
    } else {
        & tar.exe -xf $mpvArchive -C $mpvRoot
    }
    if ($LASTEXITCODE -ne 0) { throw 'mpv extraction failed' }
}
if (-not (Test-Path -LiteralPath $go)) {
    & tar.exe -xf $goArchive -C $goRoot --strip-components 1
    if ($LASTEXITCODE -ne 0) { throw 'Go extraction failed' }
}
if ((Get-FileHash -LiteralPath $mpv).Hash -ne '96339A3869BDBAEB4DDE87BD38BADA73DFDD7AC36A9B8B3139A27D947E5DC1F0' -or
    (Get-FileHash -LiteralPath $go).Hash -ne 'CD2B16395B939317E74E2237612EBD7A95CCA6D423427F71905FB26341CDB109') {
    throw 'Unexpected Windows player or Go toolchain'
}

# mpv imports the Vulkan loader even for CPU decoding. Use the copy from
# the pinned Electron distribution, independently of the system GPU driver.
$loader = Join-Path $root 'node_modules\electron\dist\vulkan-1.dll'
Copy-Item -LiteralPath $loader -Destination $mpvRoot -Force
& node "$PSScriptRoot\check-mpv.js" $mpv
if ($LASTEXITCODE -ne 0) { throw 'Windows mpv startup check failed' }

$env:GOROOT = $goRoot
$env:GOTOOLCHAIN = 'local'
Push-Location -LiteralPath (Join-Path $root 'sidecar\media-proxy')
try {
    & $go test ./...
    if ($LASTEXITCODE -ne 0) { throw 'Media proxy tests failed' }
    & $go build -trimpath '-ldflags=-s -w' -o (Join-Path $tools 'mobiletv-media-proxy.exe') .
    if ($LASTEXITCODE -ne 0) { throw 'Media proxy build failed' }
} finally {
    Pop-Location
}
