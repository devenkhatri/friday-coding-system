import express, { type Request, type Response, type NextFunction } from 'express';
import cookieParser from 'cookie-parser';
import fs from 'node:fs';
import path from 'node:path';
import { migrateLegacyState, getSetting, many } from './db.js';
import type { ProjectRow } from './db/rows.js';
import { hostForPlatform, spawnBrowserHost } from '@friday/computer';
import { DATA_DIR, ROOT, ensureDirs, HOST, PORT, WEB_DIST, SERVER_VERSION } from './env.js';
import { requireAuth } from './auth.js';
import * as memoryService from './services/memory.js';
import * as memoryImport from './services/memoryImport.js';
import * as portability from './services/portability.js';
import * as computer from './services/computer/index.js';
import * as runner from './services/runner.js';
import * as reverify from './services/reverify.js';
import * as generateEvidence from './services/generateEvidence.js';
import * as learning from './services/learning.js';
import * as verificationDiscovery from './services/verificationDiscovery.js';
import * as scheduler from './services/scheduler.js';
import * as tunnel from './services/tunnel.js';
import * as prWatch from './services/pr-watch.js';
import * as chatService from './services/chat.js';
import * as planModeService from './services/planMode.js';
import * as improveService from './services/improve.js';
import * as workflowDraft from './services/workflowDraft.js';
import * as media from './services/media.js';
import { seedBuiltinWorkflows, migrateBuiltinWorkflows, applyAgentGates } from './services/workflowSeeds.js';
import { seedMasterDataAtStartup } from './services/seed.js';
import { refreshDoctor, startDoctorTimer, stopDoctorTimer, type Check } from './services/doctor.js';
import { sseHandler, closeAll as closeAllStreams } from './sse.js';
// The composition root is the one place importing a route module is the job,
// not a layering violation: it mounts each Router below. Everything else a
// route exports (domain helpers, seed/migrate functions) belongs in a service
// and is imported from there instead - see services/tasks.js and
// services/workflowSeeds.js above.
/* eslint-disable no-restricted-imports */
import { authRouter } from './routes/auth.js';
import { projectsRouter } from './routes/projects.js';
import { tasksRouter } from './routes/tasks.js';
import { videosRouter } from './routes/videos.js';
import { proposalsRouter } from './routes/proposals.js';
import { featuresRouter } from './routes/features.js';
import { runsRouter } from './routes/runs.js';
import { chatRouter } from './routes/chat.js';
import { planModeRouter } from './routes/planMode.js';
import { reposRouter } from './routes/repos.js';
import { githubRouter } from './routes/github.js';
import { fsRouter } from './routes/fs.js';
import { attachmentsRouter } from './routes/attachments.js';
import { docsRouter } from './routes/docs.js';
import { portabilityRouter } from './routes/portability.js';
import { workflowsRouter } from './routes/workflows.js';
import { systemRouter } from './routes/system.js';
import { setupRouter } from './routes/setup.js';
import { assistantRouter } from './routes/assistant.js';
import { memoriesRouter } from './routes/memories.js';
import * as assistantMemory from './services/assistantMemory.js';
import './services/goals.js';
import './services/skills.js';
import { mediaRouter } from './routes/media.js';
import { computerPublicRouter, computerRouter } from './routes/computer.js';
/* eslint-enable no-restricted-imports */
import { HttpError, errorMessage } from './util.js';
import { log } from './log.js';

// Registered before anything else runs: a rejection or throw anywhere below -
// during boot or years into an uptime - is logged instead of silently taking
// the process down. Runs are detached child processes that the server just
// reattaches to on boot, so staying up is the right default here, matching
// the desktop app's own process handlers.
process.on('unhandledRejection', reason => log.error('unhandled rejection', reason));
process.on('uncaughtException', err => log.error('uncaught exception', err));

ensureDirs();
// Anything staged for import before the last shutdown that is now past its
// fifteen-minute window is cleared; a file still within it is left alone.
portability.sweep();
memoryService.ensureSeeds();
memoryImport.importAll();
// docs/memory-categories-plan.md, Phase 1: classifies any lesson the import
// above (or an older database) left without a category. Idempotent, so every
// boot after the first finds nothing left to do.
learning.backfillCategories();
// docs/verification-discovery-plan.md: a project that answered the old
// verification questions completely keeps that answer as its recipe.
verificationDiscovery.adoptRecordedNotes();
migrateLegacyState();
runner.recoverActiveRuns();
// Media jobs a restart interrupted go back to polling their vendor (or fail
// when there is nothing to poll), so a reattached stage's shim still gets its file.
media.resumeJobs();
reverify.listen();
generateEvidence.listen();
learning.decay();
// The stop token the desktop hotkey presents to POST /api/computer/stop.
computer.ensureStopToken();
computer.setHost(
  hostForPlatform({ scriptDir: path.join(DATA_DIR, 'assistant', 'host'), log: line => log.info(`host: ${line}`) }),
);
// The browser is a second host, started lazily on the first browser tool call.
computer.setBrowser(
  spawnBrowserHost({
    scriptPath: path.join(ROOT, 'packages', 'e2e', 'src', 'browser-host.mjs'),
    profileDir: path.join(DATA_DIR, 'browser-profile'),
    downloadsDir: path.join(DATA_DIR, 'downloads'),
    log: line => log.info(`browser: ${line}`),
  }),
);
computer.registerAllTools();
computer.setDriver(computer.claudeDriver);
// Jobs a restart interrupted cannot be resumed; they end as failed.
computer.recoverJobs();
scheduler.startSweep();
assistantMemory.startSweep();
tunnel.bootAutostart();
prWatch.startSweep();
chatService.recoverOrphanChats();
planModeService.recoverOrphanPlans();
improveService.recoverOrphanDrafts();
workflowDraft.recoverOrphanDrafts();

// Projects that existed before per-project workflows get the builtins seeded.
for (const p of many<Pick<ProjectRow, 'id'>>('SELECT id FROM projects')) seedBuiltinWorkflows(p.id, null);
// ...and existing copies are dragged onto the current seeds once (Opus plans, Sonnet executes).
migrateBuiltinWorkflows();
applyAgentGates();

// A workspace can be described by a file - projects, repos, members, labels -
// and this applies it. Create-only, so a project already here is untouched; it
// exists so that a machine with an empty projects table is one restart from
// being itself again rather than an afternoon of retyping.
await seedMasterDataAtStartup();

const app = express();
// cloudflared proxies from loopback and sets X-Forwarded-For; trust only that hop
// so login rate limiting sees the real client address through the tunnel.
app.set('trust proxy', 'loopback');
app.use(express.json({ limit: '2mb' }));
app.use(cookieParser());

app.get('/api/health', (req, res) => {
  res.json({ ok: true, app: 'friday', version: SERVER_VERSION });
});
app.use('/api/auth', authRouter);
// A video stage's friday-media shim has no session: these routes authenticate
// by the run token alone (routes/media.ts), so they mount before requireAuth.
app.use('/api', mediaRouter);
// The stop for computer use: a valid stop token stops without a session; anything
// else falls through to the session-authenticated computerRouter below.
app.use('/api', computerPublicRouter);

// Everything below requires a session. Express 5 routes async rejections to the
// error middleware natively.
app.use('/api', (req: Request, res: Response, next: NextFunction) => requireAuth(req, res, next));
app.get('/api/events', sseHandler);
app.use('/api', projectsRouter);
app.use('/api', tasksRouter);
app.use('/api', videosRouter);
app.use('/api', proposalsRouter);
app.use('/api', featuresRouter);
app.use('/api', runsRouter);
app.use('/api', chatRouter);
app.use('/api', planModeRouter);
app.use('/api', reposRouter);
app.use('/api', githubRouter);
app.use('/api', fsRouter);
app.use('/api', attachmentsRouter);
app.use('/api', docsRouter);
app.use('/api', portabilityRouter);
app.use('/api', computerRouter);
app.use('/api', workflowsRouter);
app.use('/api', systemRouter);
app.use('/api', setupRouter);
app.use('/api', assistantRouter);
app.use('/api', memoriesRouter);

app.use('/api', (req, res) => {
  res.status(404).json({ error: 'not found' });
});

app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
  if (res.headersSent) return next(err);
  const status = err instanceof HttpError ? err.status : 400;
  res.status(status).json({ error: errorMessage(err) || 'unexpected error' });
});

// ---------- static web app ----------

if (fs.existsSync(WEB_DIST)) {
  app.use(express.static(WEB_DIST));
  app.use((req, res, next) => {
    if (req.path.startsWith('/api/')) return next();
    res.sendFile(path.join(WEB_DIST, 'index.html'));
  });
} else {
  app.get('/', (req, res) => {
    res.send('Friday web app is not built yet. Run: npm run build (or npm run dev:web for development).');
  });
}

// The one human-readable block in this file: a boot banner for whoever is
// watching the terminal, not a log line, so it writes to stdout directly
// rather than through the structured logger.
function printBanner(host: string, ok: boolean, checks: Check[]): void {
  const lines = [
    '',
    '  Friday AI Workplace',
    `  http://localhost:${PORT}${host === '0.0.0.0' ? '  (also reachable on your LAN)' : ''}`,
    '',
    ...checks.map(c => `  ${c.ok ? 'OK  ' : c.required ? 'FAIL' : 'WARN'}  ${c.label.padEnd(16)} ${c.detail}`),
  ];
  if (!ok) lines.push('', '  Some required checks failed; runs will not work until they are fixed.');
  lines.push('');
  process.stdout.write(lines.join('\n') + '\n');
}

const host = HOST || (getSetting('lan_enabled') === 'true' ? '0.0.0.0' : '127.0.0.1');
const server = app.listen(PORT, host, () => {
  const { ok, checks } = refreshDoctor();
  printBanner(host, ok, checks);
});
startDoctorTimer();

// ---------- graceful shutdown ----------
//
// Stop taking new connections, end every open SSE stream so the ones already
// open cannot keep the server from closing, stop the periodic sweeps, then
// exit. A second signal while this is in flight is a no-op, and an unref'd
// failsafe forces the process down if something never settles.

let shuttingDown = false;
function shutdown(signal: NodeJS.Signals): void {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info(`received ${signal}; shutting down`);

  const failsafe = setTimeout(() => process.exit(1), 5000);
  failsafe.unref();

  server.close(() => process.exit(0));
  closeAllStreams();
  computer.currentHost().stop();
  computer.currentBrowser().stop();
  scheduler.stopSweep();
  assistantMemory.stopSweep();
  stopDoctorTimer();
  prWatch.stopSweep();
  reverify.stopListening();
  generateEvidence.stopListening();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
