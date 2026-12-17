#!/usr/bin/env bash
set -euo pipefail

DATA_DIR="${FRIDAY_DATA_DIR:-/app/data}"
PROJECTS_DIR="${FRIDAY_PROJECTS_DIR:-/app/projects}"
MEMORY_DIR="${FRIDAY_MEMORY_DIR:-/app/memory}"
CLAUDE_DIR="${CLAUDE_CONFIG_DIR:-/home/friday/.claude}"
GH_DIR="${GH_CONFIG_DIR:-/home/friday/.config/gh}"

mkdir -p "$DATA_DIR" "$PROJECTS_DIR" "$MEMORY_DIR" "$CLAUDE_DIR" "$GH_DIR"

if [ -n "${GIT_CONFIG_GLOBAL:-}" ]; then
  mkdir -p "$(dirname "$GIT_CONFIG_GLOBAL")"
fi

# Configure git identity if provided and not already set
if [ -n "${GIT_USER_NAME:-}" ] && [ -z "$(git config --global --get user.name 2>/dev/null || true)" ]; then
  git config --global user.name "$GIT_USER_NAME"
fi
if [ -n "${GIT_USER_EMAIL:-}" ] && [ -z "$(git config --global --get user.email 2>/dev/null || true)" ]; then
  git config --global user.email "$GIT_USER_EMAIL"
fi

# Allow git operations on mounted host repositories inside the container
if ! git config --global --get-all safe.directory 2>/dev/null | grep -qx '\*'; then
  git config --global --add safe.directory '*'
fi

exec "$@"
