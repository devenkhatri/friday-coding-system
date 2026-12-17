import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { PROJECTS_DIR } from '../env.js';
import { one, insert } from '../db.js';
import * as gitops from './gitops.js';
import * as memoryService from './memory.js';
import * as spec from './spec.js';
import { seedBuiltinWorkflows } from './workflowSeeds.js';
import { nowIso, HttpError } from '../util.js';

// Creates the Demo project: a small zero-dependency guestbook web app as a real
// git repo, plus two seed tasks that exercise the default workflows.

const FILES: Record<string, string> = {
  'package.json':
    JSON.stringify(
      {
        name: 'guestbook',
        version: '1.0.0',
        type: 'module',
        scripts: { start: 'node server.js', test: 'node --test' },
      },
      null,
      2,
    ) + '\n',

  'server.js': `import http from 'node:http';

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

export function createApp() {
  // Entries live in memory and reset when the server restarts.
  const entries = [];

  function html() {
    const items = entries
      .map(e => \`<li><b>\${escapeHtml(e.name)}</b>: \${escapeHtml(e.message)} <small>\${e.at}</small></li>\`)
      .join('');
    return \`<!doctype html>
<html><head><meta charset="utf-8"><title>Guestbook</title>
<style>
  body { font: 15px/1.5 system-ui, sans-serif; max-width: 640px; margin: 40px auto; padding: 0 16px; }
  li { margin: 6px 0; } small { color: #888; margin-left: 6px; }
  input, button { font: inherit; padding: 6px 10px; }
</style></head>
<body>
  <h1>Guestbook</h1>
  <form id="f"><input name="name" placeholder="Your name" required>
  <input name="message" placeholder="Say something" required>
  <button>Sign</button></form>
  <ul id="list">\${items}</ul>
  <script>
    document.getElementById('f').addEventListener('submit', async (e) => {
      e.preventDefault();
      const data = Object.fromEntries(new FormData(e.target));
      await fetch('/api/entries', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
      location.reload();
    });
  </script>
</body></html>\`;
  }

  return http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(html());
    } else if (req.method === 'GET' && req.url === '/api/entries') {
      json(res, 200, entries);
    } else if (req.method === 'POST' && req.url === '/api/entries') {
      let body = '';
      req.on('data', d => body += d);
      req.on('end', () => {
        try {
          const { name, message } = JSON.parse(body || '{}');
          if (!name || !message) return json(res, 400, { error: 'name and message are required' });
          const entry = { name: String(name), message: String(message), at: new Date().toISOString() };
          entries.push(entry);
          json(res, 201, entry);
        } catch {
          json(res, 400, { error: 'invalid JSON' });
        }
      });
    } else {
      json(res, 404, { error: 'not found' });
    }
  });
}

if (import.meta.url === \`file:///\${process.argv[1].replace(/\\\\/g, '/')}\`) {
  const port = Number(process.env.PORT || 3080);
  createApp().listen(port, () => console.log(\`guestbook on http://localhost:\${port}\`));
}
`,

  'test/guestbook.test.js': `import { test } from 'node:test';
import assert from 'node:assert';
import { createApp } from '../server.js';

function withServer(fn) {
  return new Promise((resolve, reject) => {
    const server = createApp();
    server.listen(0, async () => {
      const base = \`http://localhost:\${server.address().port}\`;
      try { await fn(base); resolve(); } catch (err) { reject(err); }
      finally { server.close(); }
    });
  });
}

test('posting an entry and reading it back', () => withServer(async (base) => {
  const post = await fetch(\`\${base}/api/entries\`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Ada', message: 'Hello!' }),
  });
  assert.strictEqual(post.status, 201);
  const list = await (await fetch(\`\${base}/api/entries\`)).json();
  assert.strictEqual(list.length, 1);
  assert.strictEqual(list[0].name, 'Ada');
}));

test('rejects an entry with no message', () => withServer(async (base) => {
  const post = await fetch(\`\${base}/api/entries\`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Ada' }),
  });
  assert.strictEqual(post.status, 400);
}));
`,

  'README.md': `# Guestbook

A tiny demo web app used by the Friday AI Workplace demo project.

- \`npm start\` runs it on http://localhost:3080
- \`npm test\` runs the test suite (node --test, no dependencies)

Entries are kept in memory and reset on restart.
`,
};

export async function createDemoProject(userId: number): Promise<number> {
  if (one('SELECT id FROM projects WHERE name = ?', 'Demo'))
    throw new HttpError(400, 'a project named Demo already exists');
  const repoDir = path.join(PROJECTS_DIR, 'Demo', 'guestbook');
  if (fs.existsSync(repoDir)) throw new HttpError(400, `${repoDir} already exists on disk`);

  fs.mkdirSync(path.join(repoDir, 'test'), { recursive: true });
  for (const [rel, content] of Object.entries(FILES)) fs.writeFileSync(path.join(repoDir, rel), content);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repoDir, stdio: 'pipe' });
  git('init', '-b', 'main');
  git('add', '-A');
  git('commit', '-m', 'Initial guestbook demo app');

  const projectId = insert('projects', { name: 'Demo', dir: 'Demo', created_by: userId, created_at: nowIso() });
  insert('project_members', { project_id: projectId, user_id: userId, role: 'admin' });
  memoryService.ensureProjectMemory({ dir: 'Demo' });
  insert('repos', {
    project_id: projectId,
    name: 'guestbook',
    path: repoDir,
    default_branch: await gitops.defaultBranch(repoDir),
    has_remote: 0,
    created_at: nowIso(),
  });
  seedBuiltinWorkflows(projectId, userId);

  const seedTasks = [
    {
      title: 'Add GET /api/stats endpoint',
      priority: 'P2',
      description:
        'Add a GET /api/stats endpoint to the guestbook that returns JSON:\n{ "total": <number of entries>, "latestAt": <ISO timestamp of newest entry or null> }\n\nAcceptance criteria:\n- Returns { total: 0, latestAt: null } when the guestbook is empty.\n- Covered by tests.',
    },
    {
      title: 'Newest entries should appear first',
      priority: 'P1',
      description:
        'Bug report: the guestbook page and GET /api/entries show entries oldest-first.\nEnd users expect the newest entry at the top of the list.\nBoth the HTML page and the API response should return newest-first.',
    },
  ];
  let pos = 0;
  for (const t of seedTasks) {
    const createdAt = nowIso();
    const id = insert('tasks', {
      project_id: projectId,
      parent_id: null,
      title: t.title,
      description: t.description,
      status: 'backlog',
      priority: t.priority,
      assignee_id: null,
      position: (pos += 1000),
      created_by: userId,
      created_at: createdAt,
      updated_at: null,
    });
    spec.recordCreated(id, { title: t.title, description: t.description }, { source: 'create', userId, createdAt });
  }
  return projectId;
}
