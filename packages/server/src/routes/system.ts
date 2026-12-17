import { Router } from 'express';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { many, one, insert, getSetting, setSetting } from '../db.js';
import type { UserRow } from '../db/rows.js';
import * as gitops from '../services/gitops.js';
import * as pushService from '../services/push.js';
import * as tunnel from '../services/tunnel.js';
import { ROOT, DESKTOP } from '../env.js';
import { requireInstanceAdmin, requireProject, publicUser, type AuthedRequest } from '../auth.js';
import { getCachedDoctor, refreshDoctor } from '../services/doctor.js';
import * as marketplace from '../services/marketplace.js';
import * as modelsService from '../services/models.js';
import * as usageService from '../services/usage.js';
import * as mediaProviders from '../services/media/providers.js';
import * as usersService from '../services/users.js';
import * as builtinAgents from '../services/builtinAgents.js';
import { createDemoProject } from '../services/demo.js';
import { workflowToYaml } from '../workflow-schema.js';
import { HttpError, nowIso } from '../util.js';
import { MEDIA_PROVIDERS, MEDIA_SETTING_KEYS } from '@friday/shared';
import { enumOf, id as idSchema, parseBody, parseParams, parseQuery, trimmedString, z } from '../validate.js';
import { emitState } from '../sse.js';
import type {
  BuiltinAgent,
  DoctorReport,
  MarketplaceEntry,
  MediaProviderTestResult,
  MediaProvidersResponse,
  ModelEntry,
  User,
} from '@friday/shared';

export const systemRouter = Router();

// ---------- request shapes ----------
//
// Every handler below parses its params, query and body through one of these before
// it touches the database. Checks a schema cannot make stay in the handler, after
// the parse, with the wording they always had.

const idParams = z.object({ id: idSchema });

systemRouter.get('/doctor', (req, res) => {
  const report: DoctorReport = getCachedDoctor();
  res.json(report);
});

// Recomputes every check now, for the Settings page's Re-check button - the only
// place a doctor visit is allowed to shell out, and only on request.
systemRouter.post('/doctor/refresh', requireInstanceAdmin, (req, res) => {
  const report: DoctorReport = refreshDoctor();
  res.json(report);
});

systemRouter.get('/users', (req, res) => {
  const payload: User[] = many<UserRow>('SELECT * FROM users ORDER BY id').map(publicUser);
  res.json(payload);
});

const roleBody = z.object({ role: enumOf(['owner', 'admin', 'member']) });

systemRouter.put('/users/:id/role', requireInstanceAdmin, (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id: targetId } = parseParams(idParams, req.params);
  const { role } = parseBody(roleBody, req.body);
  const updated = usersService.setRole(user, targetId, role);
  res.json(updated);
});

systemRouter.delete('/users/:id', requireInstanceAdmin, (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id: targetId } = parseParams(idParams, req.params);
  usersService.removeUser(user, targetId);
  res.json({ ok: true });
});

// ---------- settings ----------

const SETTING_KEYS = [
  'marketplace_url',
  'google_client_id',
  'google_client_secret',
  'github_client_id',
  'github_client_secret',
  'lan_enabled',
  'anthropic_api_key',
  // Media providers (docs/video-plan.md, Sub-project 4): every key is secret,
  // the two Local URLs are not.
  ...MEDIA_SETTING_KEYS,
];
const MASKED_KEYS: string[] = [
  'google_client_secret',
  'github_client_secret',
  'anthropic_api_key',
  ...MEDIA_SETTING_KEYS.filter(k => !k.endsWith('_url')),
];

systemRouter.get('/settings', requireInstanceAdmin, (req, res) => {
  const out: Record<string, string> = {};
  for (const k of SETTING_KEYS) out[k] = getSetting(k) ?? '';
  for (const k of MASKED_KEYS) if (out[k]) out[k] = '********';
  res.json(out);
});

// Any key not in SETTING_KEYS is ignored, same as before; a present key is always
// stringified, same as the manual coercion this replaces.
const settingsBody = z.record(z.string(), z.unknown()).default({});

systemRouter.put('/settings', requireInstanceAdmin, (req, res) => {
  const body = parseBody(settingsBody, req.body);
  for (const k of SETTING_KEYS) {
    if (body[k] === undefined) continue;
    // Every setting is a plain string field; body[k] is `unknown` only because the
    // schema accepts any JSON value, same as the direct coercion this replaces.
    // eslint-disable-next-line @typescript-eslint/no-base-to-string
    const v = String(body[k]);
    if (MASKED_KEYS.includes(k) && v === '********') continue;
    setSetting(k, v);
  }
  res.json({ ok: true, note: 'LAN binding changes take effect after a server restart' });
});

// ---------- media providers ----------

// Every provider and every priced model, for Settings and the project Video
// tab. Nothing secret: a provider is only ever reported as set up or not.
systemRouter.get('/media-providers', (req, res) => {
  const body: MediaProvidersResponse = {
    providers: mediaProviders.providerStatuses(),
    models: mediaProviders.pricedModels(),
  };
  res.json(body);
});

const providerParams = z.object({ id: enumOf(MEDIA_PROVIDERS) });

// The Test button: what is saved, not what is typed. Answers 200 either way -
// a bad key or an unreachable vendor is the result, not a failed request.
systemRouter.post('/media-providers/:id/test', requireInstanceAdmin, async (req, res) => {
  const { id: provider } = parseParams(providerParams, req.params);
  const body: MediaProviderTestResult = await mediaProviders.testProvider(provider);
  res.json(body);
});

// ---------- model registry ----------

systemRouter.get('/models', (req, res) => {
  const models: ModelEntry[] = modelsService.getModels();
  res.json({ models, syncAvailable: !!getSetting('anthropic_api_key') });
});

// modelsService.saveModels owns every check on the list's shape and each entry's
// id, so the schema here only settles that a `models` field was sent at all.
const modelsBody = z.object({ models: z.unknown() });

systemRouter.put('/models', requireInstanceAdmin, (req, res) => {
  const { models: list } = parseBody(modelsBody, req.body);
  const models: ModelEntry[] = modelsService.saveModels(list);
  res.json({ models });
  emitState(); // instance-wide: the model registry is shared by every project
});

systemRouter.post('/models/reset', requireInstanceAdmin, (req, res) => {
  const models: ModelEntry[] = modelsService.resetModels();
  res.json({ models });
  emitState();
});

// ---------- built-in agents ----------
//
// Which model (and effort) each of Friday's own agents runs as - the voice
// assistant, task drafting, the memory optimizer and the rest. Workflow stages,
// chats and whiteboards choose theirs where they are set up.

systemRouter.get('/builtin-agents', requireInstanceAdmin, (req, res) => {
  const agents: BuiltinAgent[] = builtinAgents.listBuiltinAgents();
  res.json({ agents });
});

// builtinAgents.saveBuiltinAgents owns every check on each choice (a known
// agent, a well-formed model, an effort the CLI takes), so the schema here only
// settles that a `choices` field was sent at all.
const builtinAgentsBody = z.object({ choices: z.unknown() });

systemRouter.put('/builtin-agents', requireInstanceAdmin, (req, res) => {
  const { choices } = parseBody(builtinAgentsBody, req.body);
  const agents: BuiltinAgent[] = builtinAgents.saveBuiltinAgents(choices);
  res.json({ agents });
  emitState(); // instance-wide: every project's built-in agents just changed
});

systemRouter.post('/builtin-agents/reset', requireInstanceAdmin, (req, res) => {
  const agents: BuiltinAgent[] = builtinAgents.resetBuiltinAgents();
  res.json({ agents });
  emitState();
});

systemRouter.post('/models/sync', requireInstanceAdmin, async (req, res) => {
  const models: ModelEntry[] = await modelsService.syncFromAnthropic();
  res.json({ models });
  emitState();
});

// The no-key refresh the Health page offers: folds in this Friday build's own
// baked-in model list, unlike /models/sync above which needs an Anthropic API key.
systemRouter.post('/models/refresh', requireInstanceAdmin, (req, res) => {
  const models: ModelEntry[] = modelsService.refreshDefaultModels();
  res.json({ models });
  emitState();
});

// ---------- Claude usage ----------
//
// See services/usage.ts for why day scoping is approximate and what plan_limits adds.

systemRouter.get('/usage', requireInstanceAdmin, async (req, res) => {
  res.json(await usageService.getUsage());
});

systemRouter.get('/usage/media', requireInstanceAdmin, (req, res) => {
  res.json(usageService.getMediaUsage());
});

systemRouter.get('/usage/projects', requireInstanceAdmin, (req, res) => {
  res.json(usageService.getProjectUsage());
});

// ---------- marketplace ----------

systemRouter.get('/marketplace', async (req, res) => {
  const entries: MarketplaceEntry[] = marketplace.registryUrl() ? await marketplace.fetchIndex() : [];
  res.json({ url: marketplace.registryUrl(), entries });
});

const marketplacePreviewBody = z.object({ file: trimmedString().default('') });

systemRouter.post('/marketplace/preview', async (req, res) => {
  const { file } = parseBody(marketplacePreviewBody, req.body);
  const def = await marketplace.fetchWorkflowDef(file);
  res.json({ definition: def, yaml: workflowToYaml(def) });
});

const marketplaceImportBody = z.object({
  project_id: idSchema,
  file: trimmedString().default(''),
  id: trimmedString().default(''),
});

systemRouter.post('/marketplace/import', async (req, res) => {
  const user = (req as AuthedRequest).user;
  const body = parseBody(marketplaceImportBody, req.body);
  requireProject(user, body.project_id, { admin: true });
  const def = await marketplace.fetchWorkflowDef(body.file);
  let name = def.name;
  if (one('SELECT id FROM workflows WHERE project_id = ? AND name = ?', body.project_id, name)) {
    name = `${def.name} (marketplace)`;
    if (one('SELECT id FROM workflows WHERE project_id = ? AND name = ?', body.project_id, name)) {
      throw new HttpError(400, `"${def.name}" is already imported in this project`);
    }
  }
  const id = insert('workflows', {
    project_id: body.project_id,
    name,
    description: def.description,
    definition: JSON.stringify({ ...def, name }),
    source: 'marketplace',
    origin_id: body.id,
    created_by: user.id,
    created_at: nowIso(),
    updated_at: null,
  });
  emitState({ project_id: body.project_id }); // this project just gained a workflow
  res.json({ id, name });
});

// ---------- push notifications ----------

systemRouter.get('/push/vapid-key', (req, res) => {
  res.json({ publicKey: pushService.ensureVapid().publicKey });
});

// pushService.subscribe owns the "malformed subscription" check on the object's
// shape, so the schema here only settles that one was sent at all.
const subscribeBody = z.object({ subscription: z.unknown() });

systemRouter.post('/push/subscribe', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { subscription } = parseBody(subscribeBody, req.body);
  pushService.subscribe(user.id, subscription as Parameters<typeof pushService.subscribe>[1]);
  res.json({ ok: true, devices: pushService.subscriptionCount(user.id) });
});

const unsubscribeBody = z.object({ endpoint: trimmedString().default('') });

systemRouter.post('/push/unsubscribe', (req, res) => {
  const { endpoint } = parseBody(unsubscribeBody, req.body);
  pushService.unsubscribe(endpoint);
  res.json({ ok: true });
});

systemRouter.post('/push/test', async (req, res) => {
  const user = (req as AuthedRequest).user;
  await pushService.notifyUsers([user.id], {
    title: 'Friday',
    body: 'Notifications are working on this device.',
    url: '/',
    tag: 'push-test',
  });
  res.json({ ok: true });
});

// ---------- remote tunnel ----------

systemRouter.get('/tunnel', (req, res) => {
  res.json(tunnel.getStatus());
});

systemRouter.post('/tunnel/start', requireInstanceAdmin, (req, res) => {
  res.json(tunnel.start());
});

systemRouter.post('/tunnel/stop', requireInstanceAdmin, (req, res) => {
  res.json(tunnel.stop());
});

// ---------- self-update ----------

let updateCache: { at: number; behind: number; subject: string } | null = null;

const updateStatusQuery = z.object({ force: z.string().optional() });

systemRouter.get('/update-status', async (req, res) => {
  if (DESKTOP) return res.json({ at: Date.now(), behind: 0, subject: '', desktop: true });
  const { force } = parseQuery(updateStatusQuery, req.query);
  if (updateCache && Date.now() - updateCache.at < 60_000 && force !== '1') {
    return res.json(updateCache);
  }
  try {
    await gitops.git(['fetch', 'origin'], ROOT);
    const behind = Number((await gitops.git(['rev-list', '--count', 'HEAD..origin/main'], ROOT)).stdout.trim()) || 0;
    const subject =
      behind > 0 ? (await gitops.git(['log', 'origin/main', '-1', '--format=%s'], ROOT)).stdout.trim() : '';
    updateCache = { at: Date.now(), behind, subject };
    res.json(updateCache);
  } catch {
    res.json({ at: Date.now(), behind: 0, subject: '', unavailable: true });
  }
});

systemRouter.post('/update', requireInstanceAdmin, async (req, res) => {
  if (DESKTOP) throw new HttpError(400, 'the desktop app updates itself; check its tray menu');
  await gitops.git(['fetch', 'origin'], ROOT);
  const behind = Number((await gitops.git(['rev-list', '--count', 'HEAD..origin/main'], ROOT)).stdout.trim()) || 0;
  if (behind === 0) throw new HttpError(400, 'already up to date');
  const script = path.join(ROOT, 'scripts', 'self-update.mjs');
  const child = spawn(process.execPath, [script, String(process.pid)], {
    cwd: ROOT,
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
  });
  child.unref();
  updateCache = null;
  res.json({
    ok: true,
    note: 'updating: pull, install, test, build, then a restart; active runs reattach automatically',
  });
});

// ---------- demo ----------

systemRouter.post('/create-demo', async (req, res) => {
  const user = (req as AuthedRequest).user;
  const projectId = await createDemoProject(user.id);
  emitState({ project_id: projectId }); // the new demo project itself
  res.json({ project_id: projectId });
});
