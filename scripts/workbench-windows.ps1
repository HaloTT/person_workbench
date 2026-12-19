#Requires -Version 5.1
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$root = Split-Path -Parent $PSScriptRoot
$tools = Join-Path $root '.workbench\runtime-tools'
Set-Location -LiteralPath $root

function Install-PortableTool($Name, $Uri, $Hash, $Folder, $Entry) {
    $target = Join-Path $tools $Name
    $file = Join-Path $target $Entry
    if (Test-Path -LiteralPath $file -PathType Leaf) { return $file }
    if (Test-Path -LiteralPath $target) { throw "工具目录不完整，请检查 $target 后重试。" }
    $tar = Join-Path $env:SystemRoot 'System32\tar.exe'
    if (!(Test-Path -LiteralPath $tar)) { throw '未找到 Windows 自带的 tar.exe，请安装 Node.js 24 和 pnpm 后重试。' }

    Write-Host "正在下载 $Name 到本项目，并校验 SHA-256…"
    $stage = Join-Path $tools ([IO.Path]::GetRandomFileName())
    [void][IO.Directory]::CreateDirectory($stage)
    try {
        $archive = Join-Path $stage 'download'
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
        Invoke-WebRequest -Uri $Uri -UseBasicParsing -TimeoutSec 300 -OutFile $archive
        $sha256 = [Security.Cryptography.SHA256]::Create()
        $stream = [IO.File]::OpenRead($archive)
        try { $digest = [BitConverter]::ToString($sha256.ComputeHash($stream)).Replace('-', '') }
        finally { $stream.Dispose(); $sha256.Dispose() }
        if ($digest -ne $Hash) {
            throw "$Name 下载校验失败，请检查网络后重试。"
        }
        Push-Location -LiteralPath $stage
        try {
            & $tar -xf download
            if ($LASTEXITCODE -ne 0) { throw "$Name 解压失败，请检查剩余空间或缩短项目路径。" }
        } finally { Pop-Location }
        $unpacked = Join-Path $stage $Folder
        if (!(Test-Path -LiteralPath (Join-Path $unpacked $Entry) -PathType Leaf)) { throw "$Name 缺少 $Entry。" }
        [IO.Directory]::Move($unpacked, $target)
        return $file
    } finally {
        if ([IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($stage)) -eq $tools) {
            Remove-Item -LiteralPath $stage -Recurse -Force
        }
    }
}

function Find-WorkbenchNode {
    foreach ($exe in Get-Command node.exe -CommandType Application -All -ErrorAction SilentlyContinue) {
        try {
            $version = & $exe.Source --version 2>$null
            if ($LASTEXITCODE -eq 0 -and $version -match '^v(\d+)\.' -and [int]$Matches[1] -ge 24) {
                return $exe.Source
            }
        } catch { continue }
    }
    $arch = $env:PROCESSOR_ARCHITECTURE
    if ($env:PROCESSOR_ARCHITEW6432) { $arch = $env:PROCESSOR_ARCHITEW6432 }
    if (!$arch) { $arch = [Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString() }
    if ($arch -eq 'AMD64') { $arch = 'X64' }
    switch ($arch) {
        'X64' {
            $name = 'node-v24.24.0-win-x64'
            $hash = '97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc'
        }
        'ARM64' {
            $name = 'node-v24.24.0-win-arm64'
            $hash = 'e182bd1026a6811c5ef22d8380dcc0bbb78006f752ee911f830f9b418e0da22f'
        }
        default { throw '自动安装支持 Windows x64 与 ARM64，请手动安装 Node.js 24。' }
    }
    Install-PortableTool $name "https://nodejs.org/dist/v24.24.0/$name.zip" $hash $name 'node.exe'
}

function Initialize-WorkbenchPnpm {
    if ($env:WORKBENCH_PNPM_CLI) { return }
    $network = $env:COREPACK_ENABLE_NETWORK
    try {
        # Do not let a Corepack shim fetch a global package manager during detection.
        $env:COREPACK_ENABLE_NETWORK = '0'
        $exe = Get-Command pnpm.cmd,pnpm.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($exe) {
            $version = & $exe.Source --version 2>$null
            if ($LASTEXITCODE -eq 0 -and $version -match '^(\d+)\.' -and [int]$Matches[1] -ge 9) { return }
        }
    } catch { } finally { $env:COREPACK_ENABLE_NETWORK = $network }
    $env:WORKBENCH_PNPM_CLI = Install-PortableTool 'pnpm-11.25.0' 'https://registry.npmjs.org/pnpm/-/pnpm-11.25.0.tgz' `
        '33dd0748f27e7916c4f1c8b6943461983e3453b06bbda6312a6280130b4881e5' 'package' 'bin\pnpm.mjs'
}

try {
    if (!$args.Count) { $args = @('start', '--open') }
    $command = $args[0]
    $forward = @($args | Select-Object -Skip 1)
    $restore = $null
    if ($args.Count -eq 1 -and (Test-Path -LiteralPath $command -PathType Container)) {
        $restore = (Resolve-Path -LiteralPath $command).Path
        if (!(Test-Path -LiteralPath (Join-Path $restore 'migration.json')) -and
            !(Test-Path -LiteralPath (Join-Path $restore 'manifest.json'))) {
            throw '请拖入含 migration.json 或 manifest.json 的完整迁移目录。'
        }
        $command = 'start'
        $forward = @('--open')
    }
    switch ($command) {
        'start' { $script = 'workbench-start.mjs' }
        'setup' { $script = 'workbench-setup.mjs' }
        'migrate' { $script = 'workbench-migrate.mjs' }
        'wechat' { $script = 'workbench-wechat.mjs' }
        '--help' {
            Write-Host '双击 workbench.cmd 可启动工作台并打开浏览器。可用命令如下'
            Write-Host '若要换机，请在首次启动前将整个迁移目录拖到 workbench.cmd 上。'
            Write-Host '  workbench.cmd start'
            Write-Host '  workbench.cmd setup [--restore "备份目录"] [--login] [--minimal]'
            Write-Host '  workbench.cmd migrate export "新备份目录" [--no-videos]'
            Write-Host '  workbench.cmd wechat login | status | run'
            exit 0
        }
        default { throw '无法识别命令，请运行 workbench.cmd --help 查看用法。' }
    }
    $node = Find-WorkbenchNode
    $env:Path = (Split-Path -Parent $node) + ';' + $env:Path
    if ($command -in 'setup', 'start' -and $forward -notcontains '--help') { Initialize-WorkbenchPnpm }
    if ($restore) {
        & $node (Join-Path $PSScriptRoot 'workbench-setup.mjs') --restore $restore
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    }
    & $node (Join-Path $PSScriptRoot $script) @forward
    exit $LASTEXITCODE
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
}
