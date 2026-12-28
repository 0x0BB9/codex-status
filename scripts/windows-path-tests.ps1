$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows') { throw 'Run only on a disposable Windows Actions runner' }
$root = Join-Path $env:RUNNER_TEMP ('juice-paths-' + [guid]::NewGuid())
New-Item -ItemType Directory $root | Out-Null
$desktop = (Resolve-Path 'src-tauri/src/desktop.ps1').Path.Replace("'", "''")
$legacy = (Resolve-Path 'src-tauri/src/legacy-windows.ps1').Path.Replace("'", "''")
$mock = @'
$ErrorActionPreference = 'Stop'
$script:running = $env:FIXTURE_CASE -in @('check-running','close-running')
function Get-Process { param($Id)
    if ($Id) { return [pscustomobject]@{ SessionId=7 } }
    if ($script:running) {
        $p = [pscustomobject]@{ SessionId=7; ProcessName='Codex'; Path='C:\fixture\Codex.exe'; MainWindowHandle=1 }
        $p | Add-Member ScriptMethod CloseMainWindow { $script:running=$false; return $true }
        return $p
    }
}
function Get-StartApps {
    if ($env:FIXTURE_CASE -eq 'not-installed') { return }
    [pscustomobject]@{ Name='Codex'; AppID='OpenAI.Fixture!App' }
    if ($env:FIXTURE_CASE -eq 'ambiguous') { [pscustomobject]@{ Name='ChatGPT'; AppID='OpenAI.Second!App' } }
}
function Get-AppxPackage { [pscustomobject]@{ PackageFamilyName='OpenAI.Fixture'; InstallLocation='C:\fixture' }; [pscustomobject]@{ PackageFamilyName='OpenAI.Second'; InstallLocation='C:\fixture' } }
function Get-AppxPackageManifest { param($Package)
    [pscustomobject]@{ Package=[pscustomobject]@{ Applications=[pscustomobject]@{ Application=[pscustomobject]@{ Id='App'; Executable='Codex.exe' } } } }
}
function Test-Path { param($LiteralPath,$PathType) return $true }
function Start-Sleep { param($Milliseconds) }
function Start-Process { param($FilePath,$ArgumentList)
    if ($FilePath -ne 'explorer.exe' -or $ArgumentList -ne 'shell:AppsFolder\OpenAI.Fixture!App') { throw 'Unexpected launch' }
    $script:running=$true
}
function Get-CimInstance { param($ClassName,$Filter,$ErrorAction)
    if ($env:FIXTURE_CASE -in @('legacy-running','legacy-sidecar')) {
        [pscustomobject]@{ ExecutablePath=(Join-Path $env:LOCALAPPDATA 'Codex Status Floater\codex-status-floater.exe'); CommandLine=$(if ($env:FIXTURE_CASE -eq 'legacy-sidecar') {'--floater-mcp'} else {'app'}) }
    }
}
'@
$cases = @(
    @('not-installed','check',43), @('ambiguous','check',43),
    @('check-running','check',42), @('close-running','close',10),
    @('closed','check',0), @('restart','restart',0),
    @('legacy-running','check',10), @('legacy-sidecar','check',0), @('legacy-custom','check',0)
)
try {
    foreach ($case in $cases) {
        $env:FIXTURE_CASE=$case[0]; $env:JUICE_MODE=$case[1]; $env:JUICE_LEGACY_MODE='check'
        $env:JUICE_CURRENT_EXE=Join-Path $env:LOCALAPPDATA 'Juice\codex-status-floater.exe'
        if ($case[0] -eq 'legacy-custom') { $env:JUICE_CURRENT_EXE=Join-Path $root 'custom.exe' }
        $target = if ($case[0].StartsWith('legacy-')) { $legacy } else { $desktop }
        $wrapper = Join-Path $root 'case.ps1'
        Set-Content -LiteralPath $wrapper -Value ($mock + "`n. '$target'`nexit `$LASTEXITCODE")
        & pwsh -NoProfile -NonInteractive -File $wrapper
        if ($LASTEXITCODE -ne $case[2]) { throw "$($case[0]): expected $($case[2]), got $LASTEXITCODE" }
        Write-Output "PASS $($case[0]) exit=$LASTEXITCODE (mocked OS; no real client)"
    }
} finally { Remove-Item -Recurse -Force $root }
