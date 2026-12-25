$ErrorActionPreference = 'Stop'
$session = (Get-Process -Id $PID).SessionId
$apps = @(Get-StartApps | Where-Object { $_.Name -in @('Codex','ChatGPT') -and $_.AppID -match 'OpenAI.*!' })
$installed = @(foreach ($app in $apps) {
    $parts = $app.AppID -split '!'
    $pkg = Get-AppxPackage | Where-Object { $_.PackageFamilyName -eq $parts[0] } | Select-Object -First 1
    if (!$pkg) { continue }
    $entry = (Get-AppxPackageManifest $pkg).Package.Applications.Application | Where-Object { $_.Id -eq $parts[1] } | Select-Object -First 1
    if (!$entry.Executable) { continue }
    $path = Join-Path $pkg.InstallLocation $entry.Executable
    if (Test-Path -LiteralPath $path -PathType Leaf) {
        [pscustomobject]@{ Path=$path; Id=$app.AppID }
    }
})
function DesktopProcesses {
    Get-Process | Where-Object { $_.SessionId -eq $session -and $_.ProcessName -in @('Codex','ChatGPT') -and $_.Path -in $installed.Path }
}
if ($installed.Count -ne 1) { exit 43 }
$running = @(DesktopProcesses)
$paths = @($running | Select-Object -ExpandProperty Path -Unique)
if ($paths.Count -gt 1) { exit 43 }
if ($running.Count) {
    if ($env:JUICE_MODE -eq 'check') { exit 42 }
    $target = $installed | Where-Object { $_.Path -eq $paths[0] } | Select-Object -First 1
    foreach ($p in $running) {
        if ($p.MainWindowHandle -ne 0) { [void]$p.CloseMainWindow() }
    }
    # Codex may briefly remain resident in the tray after the first close
    # request. Retry the normal window close only; never terminate the process.
    Start-Sleep -Milliseconds 800
    $remaining = @(DesktopProcesses)
    foreach ($p in $remaining) {
        if ($p.MainWindowHandle -ne 0) { [void]$p.CloseMainWindow() }
    }
    $limit = [DateTime]::UtcNow.AddSeconds(20)
    while (@(DesktopProcesses).Count) {
        if ([DateTime]::UtcNow -ge $limit) { exit 42 }
        Start-Sleep -Milliseconds 300
    }
    if ($env:JUICE_MODE -eq 'close') { exit 10 }
} else {
    if ($env:JUICE_MODE -ne 'restart') { exit 0 }
    if ($installed.Count -ne 1) { exit 43 }
    $target = $installed[0]
}
Start-Process explorer.exe "shell:AppsFolder\$($target.Id)"
$limit = [DateTime]::UtcNow.AddSeconds(25)
do {
    Start-Sleep -Milliseconds 400
    if (DesktopProcesses | Where-Object { $_.Path -eq $target.Path -and $_.MainWindowHandle -ne 0 }) { exit 0 }
} while ([DateTime]::UtcNow -lt $limit)
exit 44
