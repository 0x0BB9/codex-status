$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or $env:JUICE_CI_HOSTED -ne 'github-hosted') { throw 'Installation check requires a disposable GitHub-hosted Windows runner' }
$evidence = Join-Path $env:GITHUB_WORKSPACE 'windows-evidence'
New-Item -ItemType Directory -Force $evidence | Out-Null
Start-Transcript -Path (Join-Path $evidence 'package-check.txt')
try {
    $version = (Get-Content package.json -Raw | ConvertFrom-Json).version
    $nsis = @(Get-ChildItem src-tauri/target/release/bundle/nsis/*.exe)
    $msi = @(Get-ChildItem src-tauri/target/release/bundle/msi/*.msi)
    if ($nsis.Count -ne 1 -or $msi.Count -ne 1) { throw 'Expected exactly one NSIS and one MSI' }
    foreach ($file in @($nsis[0],$msi[0])) {
        if ($file.Length -lt 1MB -or $file.Name -notmatch [regex]::Escape($version)) { throw 'Installer size/name mismatch' }
        Get-FileHash $file.FullName -Algorithm SHA256 | Format-List
    }
    $installer = New-Object -ComObject WindowsInstaller.Installer
    $db = $installer.OpenDatabase($msi[0].FullName,0)
    $view = $db.OpenView('SELECT `Value` FROM `Property` WHERE `Property` = ''ProductVersion''')
    $view.Execute(); $record=$view.Fetch()
    if ($record.StringData(1) -ne $version) { throw 'MSI ProductVersion mismatch' }
    $view.Close()
    $view=$db.OpenView('SELECT `FileName` FROM `File`'); $view.Execute()
    $names=@(); while ($record=$view.Fetch()) { $names += $record.StringData(1) }; $view.Close()
    foreach ($name in @('codex-status-floater.exe','codex-app-server.exe','THIRD_PARTY_NOTICES.md')) {
        if (!($names | Where-Object { ($_ -split '\|')[-1] -eq $name })) { throw "Missing MSI file: $name" }
    }
    $names | Set-Content (Join-Path $evidence 'msi-files.txt')
    $install = Join-Path $env:RUNNER_TEMP ('juice-installed-' + [guid]::NewGuid())
    # NSIS requires /D to be the last argument; this installs only on the disposable runner.
    $process=Start-Process -FilePath $nsis[0].FullName -ArgumentList "/S /D=$install" -PassThru
    if (!$process.WaitForExit(120000)) { $process.Kill(); throw 'Installer timed out' }
    if ($process.ExitCode -ne 0) { throw "NSIS install failed: $($process.ExitCode)" }
    $exe=Join-Path $install 'codex-status-floater.exe'; $sidecar=Join-Path $install 'codex-app-server.exe'
    foreach ($file in @($exe,$sidecar)) {
        if (!(Test-Path -LiteralPath $file -PathType Leaf)) { throw "Installed file missing: $file" }
    }
    if (@(Get-ChildItem -LiteralPath $install -Recurse -File -Filter 'THIRD_PARTY_NOTICES.md').Count -ne 1) { throw 'Installed third-party notices missing or ambiguous' }
    $productVersion=[Diagnostics.FileVersionInfo]::GetVersionInfo($exe).ProductVersion
    if ($productVersion -notmatch ('^'+[regex]::Escape($version)+'(?:\.0)?$')) { throw "Installed ProductVersion mismatch: $productVersion" }
    $built=Get-FileHash 'src-tauri/target/release/codex-status-floater.exe'
    if ((Get-FileHash $exe).Hash -ne $built.Hash) { throw 'Installed executable differs from built executable' }
    & node scripts/windows-installed-smoke.mjs $exe $sidecar $version
    if ($LASTEXITCODE -ne 0) { throw 'Installed process smoke failed' }
    Write-Output 'PASS NSIS install + MSI metadata/content + installed MCP startup. GUI and real Codex NOT tested.'
} finally { Stop-Transcript }
