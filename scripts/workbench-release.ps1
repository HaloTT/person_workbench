#Requires -Version 7.4
[CmdletBinding()]
param(
    [string]$SourceWorktree,
    [Parameter(Mandatory)][string]$RunWorktree,
    [Parameter(Mandatory)][string]$DataDirectory,
    [Parameter(Mandatory)][string]$NodePath,
    [int]$PreviousWebProcessId,
    [int]$PreviousWechatProcessId,
    [switch]$Resume,
    [switch]$ReloadPlugins,
    [string]$MigrateFromWorktree,
    [string]$MigrationPluginsConfig
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$webPort = 8787
$entries = @{ web = 'scripts/workbench-web.mjs'; wechat = 'scripts/workbench-wechat.mjs' }
$entryArguments = @{ web = '--lan'; wechat = 'run' }

function Invoke-Git([string]$Tree, [string[]]$GitArguments) {
    $output = & git -C $Tree @GitArguments
    if ($LASTEXITCODE -ne 0) { throw "Git 操作失败：$($GitArguments[0])" }
    $output
}

function Assert-Clean([string]$Tree) {
    if (Invoke-Git $Tree @('status', '--porcelain')) { throw "工作树有未提交的改动：$Tree" }
}

function Install-Dependencies {
    Push-Location -LiteralPath $RunWorktree
    try {
        & pnpm install --frozen-lockfile --store-dir (Join-Path $DataDirectory 'pnpm-store')
        if ($LASTEXITCODE -ne 0) { throw '安装运行依赖失败。' }
    } finally { Pop-Location }
}

function Read-Process([int]$ProcessId, [string]$Role, [string]$Tree, [long]$StartedAt, [switch]$AllowRelative) {
    $process = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId=$ProcessId"
    if (!$process -or ($StartedAt -and $StartedAt -ne $process.CreationDate.ToUniversalTime().Ticks)) { return }
    $script = (Join-Path $Tree $entries[$Role]).Replace('\', '/')
    $scriptPattern = [regex]::Escape($script)
    if ($AllowRelative) { $scriptPattern += '|' + [regex]::Escape($entries[$Role]) }
    $tail = '(?:^|\s)(?:"(?:' + $scriptPattern + ')"|(?:' + $scriptPattern + '))\s+' +
        [regex]::Escape($entryArguments[$Role]) + '\s*$'
    if ($process.Name -ine 'node.exe' -or !$process.CommandLine -or $process.CommandLine.Replace('\', '/') -notmatch $tail) {
        throw "PID $ProcessId 的命令行与 $Role 不匹配。"
    }
    $process
}

function Stop-Application($Process, [string]$Role, [string]$Tree, [switch]$AllowRelative) {
    if (!$Process) { return }
    $processId = [int]$Process.ProcessId
    $current = Read-Process $processId $Role $Tree $Process.CreationDate.ToUniversalTime().Ticks -AllowRelative:$AllowRelative
    if (!$current) { return }
    $local = Get-Process -Id $processId -ErrorAction SilentlyContinue
    if (!$local) { return }
    Stop-Process -InputObject $local
    if (!$local.WaitForExit(10000)) { throw "等待 $Role 停止超时。" }
}

function Read-PortOwners {
    Get-NetTCPConnection -State Listen -LocalPort $webPort -ErrorAction SilentlyContinue |
        Select-Object -ExpandProperty OwningProcess -Unique
}

function Test-ReleaseWebOwner($Process, [string]$Tree, [switch]$AllowRelative) {
    $processId = [int]$Process.ProcessId
    $current = Read-Process $processId 'web' $Tree $Process.CreationDate.ToUniversalTime().Ticks -AllowRelative:$AllowRelative
    $owners = @(Read-PortOwners)
    if (!$current -and !$owners.Count) { return $false }
    if (!$current -or $owners.Count -ne 1 -or $owners[0] -ne $processId) {
        throw "无法核对端口 $webPort 的旧网页服务，发布已中止。"
    }
    return $true
}

function Invoke-UploadIntake([string]$Action, [switch]$AllowLegacy) {
    $request = @{
        Uri = "http://127.0.0.1:$webPort/internal/runtime/uploads/$Action"
        Method = 'Post'
        Headers = @{ 'X-Workbench-Release' = '1' }
        NoProxy = $true
        MaximumRedirection = 0
        SkipHttpErrorCheck = $true
        ConnectionTimeoutSeconds = 3
        OperationTimeoutSeconds = 3
    }
    for ($attempt = 1; $attempt -le 3; $attempt++) {
        try {
            $response = Invoke-WebRequest @request
        } catch {
            if ($attempt -eq 3) { throw "请求网页上传控制失败：$_" }
            Start-Sleep -Milliseconds 500
            continue
        }
        if ($response.StatusCode -eq 200) {
            $state = $response.Content | ConvertFrom-Json -AsHashtable -NoEnumerate
            $active = $state.activeUploads
            if ($state -isnot [System.Collections.IDictionary] -or
                ($active -isnot [int] -and $active -isnot [long]) -or $active -lt 0 -or
                $state.draining -isnot [bool] -or $state.draining -ne ($Action -eq 'drain')) {
                throw '网页上传控制返回了无效状态。'
            }
            return $state
        }
        if ($AllowLegacy -and $response.StatusCode -eq 404) { return }
        if ($response.StatusCode -notin 502, 503, 504 -or $attempt -eq 3) {
            throw "网页上传控制返回 HTTP $($response.StatusCode)。"
        }
        Start-Sleep -Milliseconds 500
    }
}

function Wait-WorkBenchUploads($Process, [string]$Tree, $Drain, [switch]$AllowRelative, [timespan]$Timeout = [timespan]::FromMinutes(15)) {
    $until = [datetime]::UtcNow + $Timeout
    $uploads = Join-Path $DataDirectory 'uploads'
    $startedAt = $Process.CreationDate.ToUniversalTime()
    $legacy = $false
    $notified = $false
    do {
        if (!(Test-ReleaseWebOwner $Process $Tree -AllowRelative:$AllowRelative)) { return }
        if (!$legacy) {
            # The request may set the gate even when its response cannot be read.
            $allowLegacy = !$Drain.MayNeedResume
            $Drain.MayNeedResume = $true
            $state = Invoke-UploadIntake 'drain' -AllowLegacy:$allowLegacy
            if ($null -eq $state) {
                $Drain.MayNeedResume = $false
                $legacy = $true
            } elseif ($state.activeUploads -eq 0) {
                return
            }
        }
        if ($legacy) {
            # Only the running version can finish partial files opened since its launch.
            $partials = @(if (Test-Path -LiteralPath $uploads -PathType Container) {
                Get-ChildItem -LiteralPath $uploads -Filter '.upload-*.part' -File -Force |
                    Where-Object { $_.CreationTimeUtc -ge $startedAt }
            })
            if (!$partials.Count) { return }
        }
        if (!$notified) {
            Write-Host '工作台正在接收视频。发布会等待上传完成，最多等待约 15 分钟。'
            $notified = $true
        }
        Start-Sleep -Seconds 2
    } while ([datetime]::UtcNow -lt $until)
    throw '等待视频上传完成超时，保留当前运行版本。'
}

function Test-Web([switch]$WithWechat) {
    try {
        $tasks = Invoke-RestMethod "http://127.0.0.1:$webPort/api/tasks" -TimeoutSec 2
        if ($null -eq $tasks.tasks) { return $false }
        if (!$WithWechat) { return $true }
        $conversation = Invoke-RestMethod "http://127.0.0.1:$webPort/api/wechat/conversation?summary=1" -TimeoutSec 2
        return $conversation.available -eq $true
    } catch { return $false }
}

function Start-Application([string]$Role, [string]$Tree, [string]$Executable) {
    $stamp = (Get-Date -Format 'yyyyMMdd-HHmmss-fff') + '-' + [guid]::NewGuid().ToString('N').Substring(0, 8)
    $stdout = Join-Path $runtimeDirectory "$Role-$stamp.log"
    $stderr = Join-Path $runtimeDirectory "$Role-$stamp.err.log"
    $script = Join-Path $Tree $entries[$Role]
    $arguments = @(
        ('"--env-file-if-exists={0}"' -f (Join-Path $DataDirectory 'local.env')),
        ('"{0}"' -f $script),
        $entryArguments[$Role]
    )
    $launched = Start-Process -FilePath $Executable -ArgumentList $arguments -WorkingDirectory $Tree -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput $stdout -RedirectStandardError $stderr `
        -Environment @{ WORKBENCH_DATA_DIR = $DataDirectory; WORKBENCH_WEB_PORT = "$webPort" }
    @{ Process = $launched; Stdout = $stdout; Stderr = $stderr }
}

function Wait-Healthy($Apps, [switch]$WithWechat) {
    $until = [datetime]::UtcNow.AddSeconds(70)
    $marker = if ($WithWechat) { '微信收件已连通' } else { '微信接收器已启动' }
    do {
        foreach ($role in 'web', 'wechat') {
            if ($Apps[$role].Process.HasExited) { throw "$role 启动失败，日志 $($Apps[$role].Stderr)" }
        }
        $wechatReady = Select-String -LiteralPath $Apps.wechat.Stdout -Pattern $marker -SimpleMatch -Quiet
        if ($wechatReady -and ((Read-PortOwners) -contains $Apps.web.Process.Id) -and (Test-Web -WithWechat:$WithWechat)) { return }
        Start-Sleep -Milliseconds 300
    } while ([datetime]::UtcNow -lt $until)
    throw "工作台健康检查超时。日志目录 $runtimeDirectory"
}

function Save-RunningState([string]$Tree, [string]$Revision, $Apps) {
    $state = @{ Checkout = $Tree; Revision = $Revision }
    foreach ($role in 'web', 'wechat') {
        $started = Read-Process $Apps[$role].Process.Id $role $Tree 0
        if (!$started) { throw "$role 在健康检查后退出。" }
        $state[$role] = @{ ProcessId = [int]$started.ProcessId; StartedAt = $started.CreationDate.ToUniversalTime().Ticks
            Executable = $started.ExecutablePath; Stdout = $Apps[$role].Stdout; Stderr = $Apps[$role].Stderr }
    }
    $temporary = "$statePath.$([guid]::NewGuid().ToString('N')).tmp"
    try {
        $state | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $temporary -Encoding utf8
        [System.IO.File]::Move($temporary, $statePath, $true)
    } finally {
        if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary }
    }
    Write-Output "$Revision 已运行。网页 PID $($state.web.ProcessId)，微信 PID $($state.wechat.ProcessId)。"
}

function Save-PluginConfig([string]$Destination, [byte[]]$Contents) {
    $temporary = "$Destination.$([guid]::NewGuid().ToString('N')).tmp"
    try {
        [System.IO.File]::WriteAllBytes($temporary, $Contents)
        [System.IO.File]::Move($temporary, $Destination, $true)
    } finally {
        if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary }
    }
}

if ($MigrateFromWorktree -and !$Resume) { throw '迁移运行目录时请使用 -Resume。' }
if ($MigrationPluginsConfig -and !$MigrateFromWorktree) { throw '迁移插件配置时需要指定原运行目录。' }
if ($Resume) {
    if ($SourceWorktree -or $PreviousWebProcessId -or $PreviousWechatProcessId) {
        throw '恢复运行时只需要运行工作树、数据目录和 Node。'
    }
    $SourceWorktree = $RunWorktree
} elseif (!$SourceWorktree) {
    throw '发布需要指定候选工作树。'
}
$SourceWorktree = (Get-Item -LiteralPath $SourceWorktree).FullName
$RunWorktree = (Get-Item -LiteralPath $RunWorktree).FullName
$DataDirectory = (Get-Item -LiteralPath $DataDirectory).FullName
$NodePath = (Get-Item -LiteralPath $NodePath).FullName
if (!$Resume -and $SourceWorktree -ieq $RunWorktree) { throw '开发工作树和运行工作树必须是不同目录。' }
if ([System.IO.Path]::GetFileName($NodePath) -ine 'node.exe') { throw 'NodePath 需要指向 node.exe。' }
if (!(Test-Path -LiteralPath (Join-Path $RunWorktree 'node_modules') -PathType Container)) { throw '运行工作树需要先安装依赖。' }

foreach ($tree in $SourceWorktree, $RunWorktree) {
    $root = Invoke-Git $tree @('rev-parse', '--show-toplevel')
    if ([System.IO.Path]::GetFullPath($root) -ine $tree) { throw "请提供工作树根目录：$tree" }
    foreach ($entry in $entries.Values) {
        if (!(Test-Path -LiteralPath (Join-Path $tree $entry) -PathType Leaf)) { throw "工作树缺少 $entry：$tree" }
    }
}
$common = Invoke-Git $RunWorktree @('rev-parse', '--path-format=absolute', '--git-common-dir')
if ((Invoke-Git $SourceWorktree @('rev-parse', '--path-format=absolute', '--git-common-dir')) -ine $common) {
    throw '开发工作树和运行工作树必须属于同一个仓库。'
}
$repository = [System.IO.Path]::GetFullPath((Split-Path -Parent $common))
if ($RunWorktree -ine $repository) { throw '正式运行目录必须是主体仓库根目录。' }
if ($MigrateFromWorktree) {
    $MigrateFromWorktree = (Get-Item -LiteralPath $MigrateFromWorktree).FullName
    if ($MigrateFromWorktree -ieq $RunWorktree -or
        [System.IO.Path]::GetFullPath((Invoke-Git $MigrateFromWorktree @('rev-parse', '--show-toplevel'))) -ine $MigrateFromWorktree -or
        (Invoke-Git $MigrateFromWorktree @('rev-parse', '--path-format=absolute', '--git-common-dir')) -ine $common) {
        throw '原运行目录需要是同一仓库的另一个工作树。'
    }
}
$pluginsPath = Join-Path $DataDirectory 'plugins.json'
$pluginsBefore = $null
$pluginsAfter = $null
if ($MigrationPluginsConfig) {
    $MigrationPluginsConfig = (Get-Item -LiteralPath $MigrationPluginsConfig).FullName
    $pluginsAfter = [System.IO.File]::ReadAllBytes($MigrationPluginsConfig)
    if ((Get-Content -LiteralPath $MigrationPluginsConfig -Raw | ConvertFrom-Json).plugins -isnot [array]) {
        throw '迁移插件配置需要 plugins 数组。'
    }
}
$runtimeDirectory = Join-Path $DataDirectory 'runtime'
[void][System.IO.Directory]::CreateDirectory($runtimeDirectory)
$statePath = Join-Path $runtimeDirectory 'running.json'
$lock = [System.IO.File]::Open((Join-Path $runtimeDirectory 'release.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
$uploadDrain = @{ MayNeedResume = $false }

try {
    if ((Invoke-Git $RunWorktree @('branch', '--show-current')) -ne 'codex/run') { throw '仓库根目录需要检出 codex/run。' }
    Assert-Clean $SourceWorktree
    Assert-Clean $RunWorktree
    $previous = Invoke-Git $RunWorktree @('rev-parse', 'HEAD')
    $candidate = Invoke-Git $SourceWorktree @('rev-parse', 'HEAD')
    [void](Invoke-Git $RunWorktree @('merge-base', '--is-ancestor', $previous, $candidate))
    $dependenciesChanged = [bool](Invoke-Git $RunWorktree @('diff', '--name-only', $previous, $candidate, '--',
        'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'))
    if ($dependenciesChanged) { [void](Get-Command pnpm) }

    $managed = Test-Path -LiteralPath $statePath -PathType Leaf
    if ($MigrateFromWorktree -and !$managed) { throw '迁移需要原运行记录。' }
    $adopting = $PreviousWebProcessId -gt 0 -and $PreviousWechatProcessId -gt 0
    if ($PreviousWebProcessId -lt 0 -or $PreviousWechatProcessId -lt 0 -or
        ((!!$PreviousWebProcessId -or !!$PreviousWechatProcessId) -and !$adopting) -or ($managed -and $adopting)) {
        throw '首次接管时请同时提供旧网页和微信进程 PID。已有运行记录后使用记录中的 PID。'
    }
    $old = @{}
    $oldExecutables = @{ web = $NodePath; wechat = $NodePath }
    $oldTree = $RunWorktree
    $oldRevision = $previous
    if ($managed) {
        $running = Get-Content -LiteralPath $statePath -Raw | ConvertFrom-Json
        $oldTree = $running.Checkout
        $expectedTree = if ($MigrateFromWorktree) { $MigrateFromWorktree } else { $RunWorktree }
        if ($oldTree -ine $expectedTree) { throw '运行记录中的目录与本次指定的目录不匹配。' }
        if ($MigrateFromWorktree) {
            Assert-Clean $oldTree
            $oldRevision = Invoke-Git $oldTree @('rev-parse', 'HEAD')
            [void](Invoke-Git $RunWorktree @('merge-base', '--is-ancestor', $oldRevision, $candidate))
        }
        if ($running.Revision -ne $oldRevision) { throw '运行分支提交与上次记录不一致。' }
        foreach ($role in 'web', 'wechat') {
            $entry = $running.$role
            if (!$entry.ProcessId -or !$entry.StartedAt) { throw "运行记录缺少 $role 的进程身份。" }
            $old[$role] = Read-Process $entry.ProcessId $role $oldTree $entry.StartedAt
            $oldExecutables[$role] = $entry.Executable
        }
    } elseif ($adopting) {
        $oldTree = $repository
        $old.web = Read-Process $PreviousWebProcessId 'web' $oldTree 0 -AllowRelative
        $old.wechat = Read-Process $PreviousWechatProcessId 'wechat' $oldTree 0 -AllowRelative
        if (!$old.web -or !$old.wechat) { throw '旧网页或微信进程已退出。请重新核对进程。' }
        foreach ($role in 'web', 'wechat') { $oldExecutables[$role] = $old[$role].ExecutablePath }
    }
    foreach ($owner in Read-PortOwners) {
        if (!$old.web -or $owner -ne $old.web.ProcessId) { throw "端口 $webPort 被未登记的进程占用。" }
    }
    if (!$ReloadPlugins -and $managed -and $oldTree -ieq $RunWorktree -and $candidate -eq $previous -and $old.web -and $old.wechat -and
        ((Read-PortOwners) -contains $old.web.ProcessId) -and (Test-Web -WithWechat) -and
        (Test-Path -LiteralPath $running.wechat.Stdout -PathType Leaf) -and
        (Select-String -LiteralPath $running.wechat.Stdout -Pattern '微信收件已连通' -SimpleMatch -Quiet)) {
        Write-Output "$candidate 已在运行。"
        return
    }

    if (!$Resume) {
        Push-Location -LiteralPath $SourceWorktree
        try {
            & $NodePath --test 'test/**/*.test.mjs'
            if ($LASTEXITCODE -ne 0) { throw '候选版本测试失败，未切换运行版本。' }
        } finally { Pop-Location }
    }
    Assert-Clean $SourceWorktree
    Assert-Clean $RunWorktree
    if ((Invoke-Git $SourceWorktree @('rev-parse', 'HEAD')) -ne $candidate -or (Invoke-Git $RunWorktree @('rev-parse', 'HEAD')) -ne $previous) {
        throw '候选或运行提交在测试期间发生变化，请重新执行发布。'
    }

    $started = @{}
    $installAttempted = $false
    $pluginsReplaced = $false
    if ($pluginsAfter) { $pluginsBefore = [System.IO.File]::ReadAllBytes($pluginsPath) }
    if ($old.web) { Wait-WorkBenchUploads $old.web $oldTree $uploadDrain -AllowRelative:$adopting }
    try {
        foreach ($role in 'wechat', 'web') { Stop-Application $old[$role] $role $oldTree -AllowRelative:$adopting }
        if ($pluginsAfter) {
            Save-PluginConfig $pluginsPath $pluginsAfter
            $pluginsReplaced = $true
        }
        [void](Invoke-Git $RunWorktree @('merge', '--ff-only', $candidate))
        if ($dependenciesChanged) {
            $installAttempted = $true
            Install-Dependencies
        }
        foreach ($role in 'web', 'wechat') { $started[$role] = Start-Application $role $RunWorktree $NodePath }
        Wait-Healthy $started -WithWechat
        Save-RunningState $RunWorktree $candidate $started
    } catch {
        $failure = $_
        try {
            foreach ($role in 'wechat', 'web') {
                if ($started[$role] -and !$started[$role].Process.HasExited) {
                    $process = $started[$role].Process
                    Stop-Process -InputObject $process
                    if (!$process.WaitForExit(10000)) { throw "等待新 $role 停止超时。" }
                }
            }
            Assert-Clean $RunWorktree
            if ((Invoke-Git $RunWorktree @('rev-parse', 'HEAD')) -ne $previous) {
                [void](Invoke-Git $RunWorktree @('reset', '--keep', $previous))
            }
            if ($installAttempted) { Install-Dependencies }
            if ($pluginsReplaced) { Save-PluginConfig $pluginsPath $pluginsBefore }
            if ($managed -or $adopting) {
                $restored = @{}
                foreach ($role in 'wechat', 'web') { Stop-Application $old[$role] $role $oldTree -AllowRelative:$adopting }
                foreach ($role in 'web', 'wechat') { $restored[$role] = Start-Application $role $oldTree $oldExecutables[$role] }
                Wait-Healthy $restored -WithWechat:(!$adopting)
                Save-RunningState $oldTree $oldRevision $restored
            }
        } catch { throw "发布失败：$failure。恢复也失败：$_" }
        throw "发布失败，已恢复先前版本：$failure"
    }
} finally {
    try {
        if ($uploadDrain.MayNeedResume) {
            $oldWeb = Read-Process $old.web.ProcessId 'web' $oldTree $old.web.CreationDate.ToUniversalTime().Ticks -AllowRelative:$adopting
            if ($oldWeb -and (Test-ReleaseWebOwner $oldWeb $oldTree -AllowRelative:$adopting)) {
                [void](Invoke-UploadIntake 'resume')
            }
        }
    } catch {
        Write-Warning "未能确认原网页服务已恢复接收上传：$_"
    } finally { $lock.Dispose() }
}
