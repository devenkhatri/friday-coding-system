# syntax=docker/dockerfile:1

# =============================================================================
# Stage 1: Build the web SPA (@friday/web)
# =============================================================================
FROM node:22-bookworm-slim AS web-builder

WORKDIR /app

# Skip Electron binary download when installing monorepo dependencies
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1

COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared/package.json ./packages/shared/
COPY packages/computer/package.json ./packages/computer/
COPY packages/server/package.json ./packages/server/
COPY packages/web/package.json ./packages/web/
COPY packages/desktop/package.json ./packages/desktop/
COPY packages/e2e/package.json ./packages/e2e/

RUN npm ci --no-audit --no-fund

COPY packages/shared ./packages/shared
COPY packages/web ./packages/web

RUN npm run build

# =============================================================================
# Stage 2: Install production workspace dependencies
# =============================================================================
FROM node:22-bookworm-slim AS prod-deps

WORKDIR /app

ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1

COPY package.json package-lock.json ./
COPY packages/shared/package.json ./packages/shared/
COPY packages/computer/package.json ./packages/computer/
COPY packages/server/package.json ./packages/server/
COPY packages/web/package.json ./packages/web/
COPY packages/desktop/package.json ./packages/desktop/
COPY packages/e2e/package.json ./packages/e2e/

RUN npm ci --omit=dev --no-audit --no-fund \
    -w @friday/shared \
    -w @friday/computer \
    -w @friday/e2e \
    -w @friday/server

# =============================================================================
# Stage 3: Runtime image
# =============================================================================
FROM node:22-bookworm-slim AS runtime

ARG INSTALL_PLAYWRIGHT=false

WORKDIR /app

# Install runtime OS dependencies:
# - git: worktrees, diffs, commits, cloning
# - gh: GitHub CLI (optional PR workflows)
# - curl, ca-certificates, gnupg: HTTPS & GitHub CLI apt repo
# - bash, tini: shell steps, PID 1 signal forwarding & zombie reaping
RUN apt-get update && apt-get install -y --no-install-recommends \
    bash \
    ca-certificates \
    curl \
    git \
    gnupg \
    tini \
    && mkdir -p -m 755 /etc/apt/keyrings \
    && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
       | tee /etc/apt/keyrings/githubcli-archive-keyring.gpg >/dev/null \
    && chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
       > /etc/apt/sources.list.d/github-cli.list \
    && apt-get update \
    && apt-get install -y --no-install-recommends gh \
    && rm -rf /var/lib/apt/lists/*

# Install Claude Code CLI globally
RUN npm install -g --no-audit --no-fund @anthropic-ai/claude-code

# Rename built-in UID/GID 1000 user ("node") to "friday"
RUN usermod -l friday -d /home/friday -m node \
    && groupmod -n friday node

# Copy workspace manifests & production node_modules
COPY package.json tsconfig.base.json ./
COPY packages/shared/package.json ./packages/shared/
COPY packages/computer/package.json ./packages/computer/
COPY packages/server/package.json ./packages/server/
COPY packages/web/package.json ./packages/web/
COPY packages/e2e/package.json ./packages/e2e/
COPY --from=prod-deps /app/node_modules ./node_modules

# Copy runtime workspace sources and built web SPA
COPY packages/shared ./packages/shared
COPY packages/computer ./packages/computer
COPY packages/e2e ./packages/e2e
COPY packages/server ./packages/server
COPY --from=web-builder /app/packages/web/dist ./packages/web/dist

# Optional: install Playwright Chromium and system deps for web verification stages
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN if [ "$INSTALL_PLAYWRIGHT" = "true" ]; then \
      node node_modules/playwright/cli.js install --with-deps chromium; \
    fi

# Prepare persistent directories with friday ownership
RUN mkdir -p /app/data /app/projects /app/memory /home/friday/.claude /home/friday/.config/gh \
    && chown -R friday:friday /app /home/friday

COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh

USER friday

ENV NODE_ENV=production \
    FRIDAY_PORT=4520 \
    FRIDAY_HOST=0.0.0.0 \
    FRIDAY_DATA_DIR=/app/data \
    FRIDAY_DB_FILE=/app/data/friday.db \
    FRIDAY_PROJECTS_DIR=/app/projects \
    FRIDAY_MEMORY_DIR=/app/memory \
    FRIDAY_WEB_DIST=/app/packages/web/dist \
    FRIDAY_BROWSER_HEADLESS=1 \
    FRIDAY_BROWSER_CHANNEL=bundled \
    GIT_CONFIG_GLOBAL=/app/data/.gitconfig

EXPOSE 4520

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.FRIDAY_PORT || 4520) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/docker-entrypoint.sh"]
CMD ["node", "--no-warnings", "--import", "tsx", "packages/server/src/index.ts"]
