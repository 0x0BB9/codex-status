$ErrorActionPreference = 'Stop'
$oldName = 'Codex Status Floater'
$binary = 'codex-status-floater.exe'
$roots = @($env:LOCALAPPDATA, $env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:ProgramW6432) | Where-Object { $_ } | Select-Object -Unique
$old = @($roots | ForEach-Object { Join-Path $_ "$oldName\$binary" })
$new = @($roots | ForEach-Object { Join-Path $_ "Juice\$binary" })
$exe = $env:JUICE_CURRENT_EXE
if ($exe -notin $new) { exit 0 }
$session = (Get-Process -Id $PID).SessionId
$running = Get-CimInstance Win32_Process -Filter "Name = '$binary' AND SessionId = $session" -ErrorAction SilentlyContinue |
    Where-Object { $_.ExecutablePath -in $old -and $_.CommandLine -notmatch '--floater-mcp' }
if ($running) { exit 10 }
if ($env:JUICE_LEGACY_MODE -ne 'migrate') { exit 0 }
$found = @($old | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf }).Count -gt 0
$shell = New-Object -ComObject WScript.Shell
foreach ($folder in @('DesktopDirectory','Programs','Startup')) {
    $base = [Environment]::GetFolderPath($folder)
    if (!$base) { continue }
    foreach ($rel in @("$oldName.lnk", "$oldName\$oldName.lnk")) {
        $path = Join-Path $base $rel
        if (!(Test-Path -LiteralPath $path -PathType Leaf)) { continue }
        try {
            if ((Get-Item -LiteralPath $path).Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
            $link = $shell.CreateShortcut($path)
            if ($link.TargetPath -notin $old) { continue }
            $found = $true
            if ($link.Arguments) { continue }
            $backup = Join-Path $env:LOCALAPPDATA "Juice-Shortcut-Backups\$folder\$rel.bak"
            [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($backup))
            if (![IO.File]::Exists($backup)) { [IO.File]::Copy($path, $backup) }
            $link.TargetPath = $exe
            $link.WorkingDirectory = [IO.Path]::GetDirectoryName($exe)
            $link.IconLocation = "$exe,0"
            $link.Save()
        } catch { continue }
    }
}
if ($found) { exit 11 }
exit 0
