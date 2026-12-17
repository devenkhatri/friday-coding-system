# Friday AI Workplace - Windows installer.
#
#   powershell -ExecutionPolicy Bypass -File install.ps1 [-Dir <path>] [-AutoStart]
#
# Installs prerequisites it can (git, Node 22+ via winget, with consent),
# clones or updates the repo, installs and builds, then creates "Friday"
# shortcuts (Desktop + Start Menu) that boot the server hidden and open the
# app. -AutoStart also launches Friday at login.
param(
  [string]$Dir = "$env:USERPROFILE\Friday",
  [switch]$AutoStart
)

$ErrorActionPreference = 'Stop'
$Repo = 'https://github.com/jwalkoshti21/friday.git'

function Say($m) { Write-Host "[friday] $m" }

function Resolve-Winget {
  $c = Get-Command winget -ErrorAction SilentlyContinue
  if ($c) { return $c.Source }
  $p = "$env:LOCALAPPDATA\Microsoft\WindowsApps\winget.exe"
  if (Test-Path $p) { return $p }
  return $null
}

function Ensure-Tool($name, $wingetId, $required) {
  if (Get-Command $name -ErrorAction SilentlyContinue) { Say "$name: found"; return }
  $wg = Resolve-Winget
  if ($wg) {
    Say "$name is missing; installing via winget ($wingetId)..."
    & $wg install $wingetId --accept-source-agreements --accept-package-agreements
    $env:Path = [Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')
    if (Get-Command $name -ErrorAction SilentlyContinue) { Say "$name: installed"; return }
  }
  if ($required) { throw "$name is required. Install it, then run this script again." }
  Say "$name: not installed (optional; Friday's in-app doctor explains what it unlocks)"
}

Say 'checking prerequisites...'
Ensure-Tool 'git' 'Git.Git' $true
Ensure-Tool 'node' 'OpenJS.NodeJS.LTS' $true
$nodeMajor = [int]((node --version).TrimStart('v').Split('.')[0])
if ($nodeMajor -lt 22) { throw "Node 22+ is required (found $(node --version)). Update Node, then rerun." }
Ensure-Tool 'gh' 'GitHub.cli' $false
Ensure-Tool 'cloudflared' 'Cloudflare.cloudflared' $false
if (-not (Get-Command claude -ErrorAction SilentlyContinue)) {
  Say 'Claude Code CLI not found - agents need it. Install from https://claude.com/claude-code and run "claude login".'
}

if (Test-Path (Join-Path $Dir '.git')) {
  Say "updating existing install at $Dir"
  git -C $Dir pull origin main
} else {
  Say "cloning into $Dir (the repo is private: a GitHub sign-in window may appear)"
  $cloned = $false
  # Prefer gh when it is already signed in; otherwise plain git, where Git
  # Credential Manager walks the user through browser sign-in.
  if (Get-Command gh -ErrorAction SilentlyContinue) {
    gh auth status 2>$null | Out-Null
    if ($LASTEXITCODE -eq 0) {
      gh repo clone jwalkoshti21/friday $Dir 2>$null
      if ($LASTEXITCODE -eq 0) { $cloned = $true }
    }
  }
  if (-not $cloned) {
    git clone $Repo $Dir
    if ($LASTEXITCODE -ne 0) {
      Say ''
      Say 'Could not clone. Friday is a private repository:'
      Say ' - sign in with a GitHub account that HAS access, or'
      Say ' - ask the owner to add your GitHub account as a collaborator on jwalkoshti21/friday,'
      Say '   then run this installer again.'
      exit 1
    }
  }
}

Say 'installing dependencies...'
Push-Location $Dir
npm install --no-audit --no-fund
Say 'building the web app...'
npm run build
Pop-Location

# App icon for the shortcuts, derived from the PWA icon.
Say 'creating shortcuts...'
Add-Type -AssemblyName System.Drawing
$icoPath = Join-Path $Dir 'scripts\friday.ico'
$png = [System.Drawing.Bitmap]::FromFile((Join-Path $Dir 'packages\web\public\icon-512.png'))
$resized = New-Object System.Drawing.Bitmap($png, 64, 64)
$icon = [System.Drawing.Icon]::FromHandle($resized.GetHicon())
$fs = [System.IO.File]::Create($icoPath)
$icon.Save($fs); $fs.Close(); $icon.Dispose(); $resized.Dispose(); $png.Dispose()

$shell = New-Object -ComObject WScript.Shell
function Make-Shortcut($at) {
  $sc = $shell.CreateShortcut($at)
  $sc.TargetPath = 'wscript.exe'
  $sc.Arguments = '"' + (Join-Path $Dir 'scripts\Friday.vbs') + '"'
  $sc.WorkingDirectory = $Dir
  $sc.IconLocation = $icoPath
  $sc.Description = 'Friday AI Workplace'
  $sc.Save()
}
Make-Shortcut (Join-Path ([Environment]::GetFolderPath('Desktop')) 'Friday.lnk')
$startMenu = Join-Path ([Environment]::GetFolderPath('Programs')) 'Friday.lnk'
Make-Shortcut $startMenu
if ($AutoStart) {
  Make-Shortcut (Join-Path ([Environment]::GetFolderPath('Startup')) 'Friday.lnk')
  Say 'auto-start at login: enabled'
}

Say ''
Say 'done. Launch Friday from the Desktop or Start Menu shortcut;'
Say 'first visit sets up your account at http://localhost:4520'
