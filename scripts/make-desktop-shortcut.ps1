# Creates (or refreshes) a "Friday" shortcut on the Desktop and in the Start Menu
# that starts Friday as the desktop app from this checkout, with the Friday icon.
# Run: powershell -ExecutionPolicy Bypass -File scripts/make-desktop-shortcut.ps1
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$node = (Get-Command node).Source
$launcher = Join-Path $root 'scripts\launch-desktop.mjs'
$icon = Join-Path $root 'packages\desktop\build\icon.ico'
$vbs = Join-Path $root 'scripts\FridayDesktop.vbs'

# A .vbs wrapper so no console window flashes when the shortcut is clicked.
$vbsBody = @"
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = "$root"
sh.Run """$node"" ""$launcher""", 0, False
"@
Set-Content -Path $vbs -Value $vbsBody -Encoding ASCII

$shell = New-Object -ComObject WScript.Shell
foreach ($dir in @([Environment]::GetFolderPath('Desktop'), (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'))) {
  $lnk = $shell.CreateShortcut((Join-Path $dir 'Friday.lnk'))
  $lnk.TargetPath = 'wscript.exe'
  $lnk.Arguments = "`"$vbs`""
  $lnk.WorkingDirectory = $root
  $lnk.IconLocation = "$icon,0"
  $lnk.Description = 'Friday AI Workplace'
  $lnk.Save()
  Write-Host "shortcut: $(Join-Path $dir 'Friday.lnk')"
}
