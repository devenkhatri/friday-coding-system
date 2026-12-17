#!/usr/bin/env bash
# Friday AI Workplace - macOS / Linux installer.
#
#   bash install.sh [install-dir]
#
# Checks prerequisites (git, Node 22+), clones or updates the repo, installs
# and builds, then creates a `friday` command plus a clickable launcher
# (Linux: an application-menu entry; macOS: ~/Applications/Friday.command).
set -euo pipefail

DIR="${1:-$HOME/friday}"
REPO="https://github.com/jwalkoshti21/friday.git"

say() { echo "[friday] $*"; }
need() {
  if ! command -v "$1" > /dev/null 2>&1; then
    say "MISSING: $1 - $2"
    exit 1
  fi
  say "$1: found"
}

say "checking prerequisites..."
need git "install from your package manager (apt install git / brew install git)"
need node "install Node 22+ (https://nodejs.org, or: brew install node / nvm install 22)"
NODE_MAJOR="$(node --version | sed 's/^v//' | cut -d. -f1)"
if [ "$NODE_MAJOR" -lt 22 ]; then
  say "Node 22+ is required (found $(node --version))"
  exit 1
fi
command -v gh > /dev/null 2>&1 || say "gh: not installed (optional - unlocks the PR step; brew install gh / apt install gh)"
command -v cloudflared > /dev/null 2>&1 || say "cloudflared: not installed (optional - unlocks remote access; brew install cloudflared)"
command -v claude > /dev/null 2>&1 || say "claude: not installed - agents need the Claude Code CLI (https://claude.com/claude-code), then: claude login"

if [ -d "$DIR/.git" ]; then
  say "updating existing install at $DIR"
  git -C "$DIR" pull origin main
else
  say "cloning into $DIR (the repo is private; GitHub authentication is required)"
  cloned=0
  # Prefer gh when signed in; plain git otherwise (may prompt for credentials).
  if command -v gh > /dev/null 2>&1 && gh auth status > /dev/null 2>&1; then
    gh repo clone jwalkoshti21/friday "$DIR" && cloned=1 || true
  fi
  if [ "$cloned" -ne 1 ]; then
    if ! git clone "$REPO" "$DIR"; then
      say ""
      say "Could not clone. Friday is a private repository:"
      say " - authenticate as a GitHub account that HAS access (easiest: install gh and run 'gh auth login'), or"
      say " - ask the owner to add your GitHub account as a collaborator on jwalkoshti21/friday,"
      say "   then run this installer again."
      exit 1
    fi
  fi
fi

say "installing dependencies..."
cd "$DIR"
npm install --no-audit --no-fund
say "building the web app..."
npm run build

say "creating launcher..."
mkdir -p "$HOME/.local/bin"
cat > "$HOME/.local/bin/friday" << EOF
#!/usr/bin/env bash
exec node "$DIR/scripts/launch.mjs" "\$@"
EOF
chmod +x "$HOME/.local/bin/friday"

if [ "$(uname)" = "Darwin" ]; then
  mkdir -p "$HOME/Applications"
  cat > "$HOME/Applications/Friday.command" << EOF
#!/usr/bin/env bash
node "$DIR/scripts/launch.mjs"
EOF
  chmod +x "$HOME/Applications/Friday.command"
  say "created ~/Applications/Friday.command (double-click to launch)"
else
  mkdir -p "$HOME/.local/share/applications"
  cat > "$HOME/.local/share/applications/friday.desktop" << EOF
[Desktop Entry]
Type=Application
Name=Friday
Comment=Friday AI Workplace
Exec=node $DIR/scripts/launch.mjs
Icon=$DIR/packages/web/public/icon-512.png
Terminal=false
Categories=Development;
EOF
  say "created an application-menu entry (Friday)"
fi

say ""
say "done. Run: friday   (or use the clickable launcher)"
say "first visit sets up your account at http://localhost:4520"
