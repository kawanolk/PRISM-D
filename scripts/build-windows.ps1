# Build the portable Windows desktop folder and ZIP with MSVC or Windows GNU.
# Run npm ci --ignore-scripts before invoking this script.
[CmdletBinding()]
param([string]$OutputDirectory = 'dist/PRISM-D-Desktop')
$ErrorActionPreference = 'Stop'
$oldPath = $env:PATH
Push-Location (Split-Path -Parent $PSScriptRoot)
try {
    $triple = ((rustc -vV | Select-String '^host: ').Line -split ' ')[1]
    if ($triple -notin 'x86_64-pc-windows-gnu','x86_64-pc-windows-msvc') {
        throw "Expected a Windows x64 Rust host. Current host: $triple"
    }
    $gnu = $triple.EndsWith('-gnu')
    if ($gnu -and !(Get-Command dlltool.exe -ErrorAction SilentlyContinue)) {
        # LLVM's archive utility also implements dlltool when invoked by that name.
        $tool = Join-Path (rustc --print sysroot) "lib/rustlib/$triple/bin/llvm-ar.exe"
        if (!(Test-Path -LiteralPath $tool)) { throw 'Run rustup component add llvm-tools-preview first.' }
        $bin = New-Item -ItemType Directory -Force -Path 'target/prism-build-tools'
        Copy-Item -LiteralPath $tool -Destination (Join-Path $bin.FullName 'dlltool.exe')
        $env:PATH = "$($bin.FullName);$env:PATH"
    }
    cargo build --release --locked
    if ($LASTEXITCODE) { throw 'Build failed' }
    $metadata = cargo metadata --locked --offline --format-version 1 --filter-platform $triple | ConvertFrom-Json
    if ($LASTEXITCODE) { throw 'Cannot read Cargo metadata' }
    $release = Join-Path $metadata.target_directory 'release'
    $app = Join-Path $release 'prism-d.exe'
    if ($gnu) {
        $sys = @($metadata.packages | Where-Object name -eq 'webview2-com-sys')
        if ($sys.Count -ne 1) { throw 'Could not identify the WebView2 SDK' }
        $loader = Join-Path (Split-Path -Parent $sys[0].manifest_path) 'x64/WebView2Loader.dll'
        Copy-Item -LiteralPath $loader -Destination $release
    }
    $stage = if ([IO.Path]::IsPathRooted($OutputDirectory)) {
        [IO.Path]::GetFullPath($OutputDirectory)
    } else {
        [IO.Path]::GetFullPath((Join-Path $PWD $OutputDirectory))
    }
    if ((Test-Path -LiteralPath $stage) -or (Test-Path -LiteralPath "$stage.zip")) {
        throw 'Destination exists. Choose a new -OutputDirectory.'
    }
    $licenses = New-Item -ItemType Directory -Path (Join-Path $stage 'licenses') -Force
    Copy-Item -LiteralPath $app -Destination (Join-Path $stage 'PRISM-D.exe')
    if ($gnu) { Copy-Item -LiteralPath $loader -Destination $stage }
    Copy-Item -LiteralPath 'THIRD_PARTY.md','.github/DESKTOP.md','.github/INSPECTION-API.md','.github/BRIDGE.md','.github/AI-WORKFLOW.md' -Destination $stage
    $tools = New-Item -ItemType Directory -Path (Join-Path $stage 'scripts')
    Copy-Item -LiteralPath 'scripts/prism_bridge.py' -Destination $tools.FullName
    Get-ChildItem -LiteralPath 'licenses' -Filter '*.txt' -File | Copy-Item -Destination $licenses.FullName
    Compress-Archive -LiteralPath $stage -DestinationPath "$stage.zip" -CompressionLevel Optimal
    Write-Output "$stage.zip"
} finally {
    $env:PATH = $oldPath
    Pop-Location
}
