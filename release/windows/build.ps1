param(
    [Parameter(Mandatory)][string] $Source,
    [Parameter(Mandatory)][string] $OutputDir
)

$ErrorActionPreference = 'Stop'
$sourceRoot = (Resolve-Path $Source).Path
$outputRoot = (New-Item -ItemType Directory -Path $OutputDir -Force).FullName
$nodeRelease = 'node-v24.22.3-win-x64'
$version = (Get-Content (Join-Path $sourceRoot 'package.json') -Raw | ConvertFrom-Json).version
$work = (New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid()))).FullName

try {
    $download = Join-Path $work "$nodeRelease.zip"
    Invoke-WebRequest "https://nodejs.org/dist/v24.22.3/$nodeRelease.zip" -OutFile $download
    $expected = 'e612af99f626ab415ea225af6bce5c971feb448cb5cae250bb1c3fa50c5f7d9f'
    if ((Get-FileHash $download -Algorithm SHA256).Hash -ne $expected) {
        throw 'Node.js 运行时 SHA-256 校验失败'
    }
    Expand-Archive -Path $download -DestinationPath $work
    $nodeHome = Join-Path $work $nodeRelease
    $nodeExe = Join-Path $nodeHome 'node.exe'
    $npm = Join-Path $nodeHome 'node_modules/npm/bin/npm-cli.js'
    $env:PATH = "$nodeHome;$env:PATH"
    $PSNativeCommandUseErrorActionPreference = $true

    Push-Location $sourceRoot
    try {
        & $nodeExe $npm ci --no-fund --no-audit
        & $nodeExe $npm run build
        & $nodeExe $npm prune --omit=dev --ignore-scripts --no-fund --no-audit
    } finally {
        Pop-Location
    }

    $name = "moedoodle-v$version-win"
    $bundle = Join-Path $work $name
    $app = (New-Item -ItemType Directory -Path (Join-Path $bundle 'app') -Force).FullName
    $runtime = (New-Item -ItemType Directory -Path (Join-Path $bundle 'runtime')).FullName
    Copy-Item $nodeExe, (Join-Path $nodeHome 'LICENSE') -Destination $runtime
    Copy-Item (Join-Path $sourceRoot 'LICENSE') -Destination $bundle
    foreach ($path in 'dist', 'node_modules', 'package.json') {
        Copy-Item (Join-Path $sourceRoot $path) -Destination $app -Recurse
    }
    Copy-Item (Join-Path $PSScriptRoot 'launch.mjs'), (Join-Path $PSScriptRoot 'update.mjs'), (Join-Path $PSScriptRoot 'README.md') -Destination $bundle
    Copy-Item (Join-Path $sourceRoot 'scripts/restore-backup.mjs') -Destination $bundle
    foreach ($script in 'Start.cmd', 'Restore.cmd', 'Update.cmd') {
        $batch = (Get-Content (Join-Path $PSScriptRoot $script) -Raw) -replace '\r?\n', "`r`n"
        [IO.File]::WriteAllText((Join-Path $bundle $script), $batch, [Text.Encoding]::ASCII)
    }
    [IO.Compression.ZipFile]::CreateFromDirectory(
        $bundle, (Join-Path $outputRoot "$name.zip"), [IO.Compression.CompressionLevel]::Optimal, $true
    )
} finally {
    Remove-Item $work -Recurse -Force
}
