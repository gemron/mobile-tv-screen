function Get-FFmpegArtifactHashes([string]$Root) {
    $rootPath = (Get-Item -LiteralPath $Root).FullName
    $runtime = @(Get-Content -LiteralPath (Join-Path $rootPath 'runtime-files.txt'))
    if ('ffmpeg.exe' -notin $runtime -or 'ffprobe.exe' -notin $runtime) {
        throw 'Missing FFmpeg executables in runtime-files.txt.'
    }
    foreach ($name in $runtime) {
        if ($name -notmatch '^[a-zA-Z0-9_.+-]+\.(dll|exe)$' -or
            -not (Test-Path -LiteralPath (Join-Path (Join-Path $rootPath 'bin') $name) -PathType Leaf)) {
            throw "Missing or invalid FFmpeg runtime file: $name"
        }
    }

    $files = @(
        Get-Item -LiteralPath (Join-Path $rootPath 'LICENSE'), (Join-Path $rootPath 'README.txt'), (Join-Path $rootPath 'runtime-files.txt')
        Get-ChildItem -LiteralPath (Join-Path $rootPath 'bin') -File
        Get-ChildItem -LiteralPath (Join-Path $rootPath 'licenses') -File -Recurse
    )
    $hashes = [ordered]@{}
    foreach ($file in ($files | Sort-Object FullName)) {
        if ($file.PSIsContainer) { throw "Expected an FFmpeg file: $($file.FullName)" }
        $name = $file.FullName.Substring($rootPath.Length + 1).Replace('\', '/')
        $hashes[$name] = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash
    }
    foreach ($notice in @('licenses/build-ffmpeg.sh', 'licenses/build-dependencies.txt', 'licenses/runtime-packages.txt')) {
        if (-not $hashes.Contains($notice)) { throw "Missing FFmpeg notice: $notice" }
    }
    return $hashes
}

function Write-FFmpegArtifactManifest([string]$Root, [string]$CacheKey) {
    $hashes = Get-FFmpegArtifactHashes $Root
    if ($hashes['licenses/build-dependencies.txt'] -ne $CacheKey) { throw 'FFmpeg build inputs do not match the cache key.' }
    @{ key = $CacheKey; files = $hashes } | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $Root 'cache-manifest.json') -Encoding UTF8
}

function Assert-FFmpegArtifact([string]$Root, [string]$CacheKey, [string]$Recipe, [string]$Version) {
    $manifest = Get-Content -LiteralPath (Join-Path $Root 'cache-manifest.json') -Raw | ConvertFrom-Json
    if ($manifest.key -cne $CacheKey -or -not $manifest.files) { throw 'FFmpeg cache manifest has a different key or no file hashes.' }
    $hashes = Get-FFmpegArtifactHashes $Root
    if ($hashes['licenses/build-dependencies.txt'] -ne $CacheKey -or
        $hashes['licenses/build-ffmpeg.sh'] -ne (Get-FileHash -LiteralPath $Recipe -Algorithm SHA256).Hash -or
        $hashes.Count -ne @($manifest.files.PSObject.Properties).Count) {
        throw 'FFmpeg cache inputs or file list changed.'
    }
    foreach ($name in $hashes.Keys) {
        if ($hashes[$name] -ne $manifest.files.PSObject.Properties[$name].Value) { throw "FFmpeg cache checksum mismatch: $name" }
    }
    foreach ($tool in @('ffmpeg', 'ffprobe')) {
        $exe = Join-Path $Root "bin\$tool.exe"
        $output = @(& $exe -version)
        if ($LASTEXITCODE -ne 0 -or $output[0] -notmatch ('^' + $tool + ' version ' + [regex]::Escape($Version) + '(\s|$)')) {
            throw "Restored $tool failed to start with the expected version."
        }
    }
}
