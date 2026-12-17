import { describe, it, expect, beforeEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { one, many, run } from '../db.js';
import { makeOwner } from '../test/fixtures.js';
import { applySeedSpec, parseSeedSpec, exportMasterData, readSeedFile, seedMasterData } from './seed.js';

// The workspace - projects, repos, members, labels - is the one thing here that
// cannot be rebuilt from the code, and this instance found that out the hard way.
// These tests hold the two properties that make the seeder worth having: it can
// rebuild an empty database from a file, and running it against a database that
// already has the data changes nothing.

vi.mock('./memory.js', async () => ({ ...(await vi.importActual<any>('./memory.js')), ensureProjectMemory: vi.fn() }));

// Seeding a repo reads the checkout itself rather than trusting the file, so
// every repo in the spec costs four real git processes (is it a repo, the two
// it takes to find the default branch with no origin to ask, has it a remote),
// and the round-trip below pays that twice over - a dozen spawns in one test.
// On a busy machine, where the full suite runs files in parallel, that has
// taken over vitest's 5 s default. Same reason gitops.test.ts raises it: the
// budget is about process start-up, not about the code under test.
vi.setConfig({ testTimeout: 30_000 });

let owner = { id: 0, email: '' };
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-seed-'));

// A real checkout on disk, because the seeder refuses a path that is not one.
// (Not the `makeRepo` fixture: that inserts a repo row, which is the very thing
// these tests are watching the seeder do.)
function makeCheckout(name: string): string {
  const dir = path.join(TMP, name);
  if (fs.existsSync(dir)) return dir;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'README.md'), `# ${name}\n`);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
  git('init', '-b', 'master');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '--allow-empty', '-m', 'init');
  return dir;
}

const backend = makeCheckout('nvocc-backend');
const frontend = makeCheckout('nvocc-frontend');

const spec = () =>
  parseSeedSpec(
    [
      'version: 1',
      'projects:',
      '  - name: NVOCC',
      `    root_path: ${JSON.stringify(TMP)}`,
      '    prefix: NV',
      '    max_concurrent: 3',
      '    default_repo: nvocc-backend',
      '    members:',
      // Shouted, so the case-insensitive lookup is exercised rather than assumed.
      `      - email: ${owner.email.toUpperCase()}`,
      '        role: admin',
      '    repos:',
      `      - path: ${JSON.stringify(backend)}`,
      `      - path: ${JSON.stringify(frontend)}`,
      '    labels:',
      "      - { name: backend, color: '#112233' }",
    ].join('\n'),
  );

beforeEach(() => {
  for (const t of ['labels', 'project_members', 'repos', 'tasks', 'workflows', 'projects', 'users']) {
    run(`DELETE FROM ${t}`);
  }
  owner = makeOwner({ name: 'Owner' });
});

describe('parseSeedSpec', () => {
  it('refuses a file that describes nothing, so an empty seed is an error rather than a silent no-op', () => {
    expect(() => parseSeedSpec('')).toThrow(/empty|not a YAML mapping/);
    expect(() => parseSeedSpec('version: 1\nprojects: []')).toThrow(/no projects/);
    expect(() => parseSeedSpec('projects:\n  - prefix: NV')).toThrow(/projects\[0\] has no name/);
  });

  it('fills in the defaults a hand-written file leaves out', () => {
    const s = parseSeedSpec('projects:\n  - name: Acme');
    expect(s.projects[0]).toMatchObject({
      name: 'Acme',
      root_path: null,
      auto_run: false,
      max_concurrent: 2,
      max_run_cost: 0,
      repos: [],
      members: [],
      labels: [],
    });
  });

  it('drops a repo with no path and a member with no email rather than inserting a blank row', () => {
    const s = parseSeedSpec(
      [
        'projects:',
        '  - name: Acme',
        '    repos:',
        '      - path: ""',
        '      - default_branch: main',
        '    members:',
        '      - role: admin',
      ].join('\n'),
    );
    expect(s.projects[0].repos).toEqual([]);
    expect(s.projects[0].members).toEqual([]);
  });
});

describe('applySeedSpec on an empty database', () => {
  it('creates the project, its repos, its member and its labels', async () => {
    const report = await applySeedSpec(spec());

    const p = one<any>('SELECT * FROM projects WHERE name = ?', 'NVOCC')!;
    expect(p).toBeTruthy();
    expect(p.prefix).toBe('NV');
    expect(p.max_concurrent).toBe(3);
    expect(p.root_path).toBe(path.resolve(TMP));

    // The repo name is the folder name, and the branch is read off the checkout
    // rather than trusted from the file.
    const repos = many<any>('SELECT * FROM repos WHERE project_id = ? ORDER BY name', p.id);
    expect(repos.map(r => r.name)).toEqual(['nvocc-backend', 'nvocc-frontend']);
    expect(repos[0].default_branch).toBe('master');
    expect(p.default_repo_id).toBe(repos[0].id);

    // Email match is case-insensitive: the file shouts the address.
    expect(one('SELECT 1 FROM project_members WHERE project_id = ? AND user_id = ?', p.id, owner.id)).toBeTruthy();
    expect(one<any>('SELECT color FROM labels WHERE project_id = ?', p.id)!.color).toBe('#112233');

    // And a project without workflows cannot run anything, so it gets the builtins.
    expect(many('SELECT 1 FROM workflows WHERE project_id = ?', p.id).length).toBeGreaterThan(0);

    expect(report.skipped).toBe(0);
    expect(report.entries.find(e => e.kind === 'project')).toMatchObject({ name: 'NVOCC', action: 'created' });
  });

  it('makes the first account an admin when the file names no members, so the project is not seeded out of reach', async () => {
    const s = spec();
    s.projects[0].members = [];
    await applySeedSpec(s);
    const p = one<any>('SELECT id FROM projects WHERE name = ?', 'NVOCC')!;
    expect(one<any>('SELECT role FROM project_members WHERE project_id = ?', p.id)).toMatchObject({ role: 'admin' });
  });

  it('skips a repo that is not a checkout, and says which path to clone', async () => {
    const s = spec();
    s.projects[0].repos = [{ path: path.join(TMP, 'never-cloned') }];
    const report = await applySeedSpec(s);

    expect(many('SELECT 1 FROM repos')).toEqual([]);
    const skipped = report.entries.find(e => e.kind === 'repo')!;
    expect(skipped.action).toBe('skipped');
    expect(skipped.detail).toContain(path.join(TMP, 'never-cloned'));
    // The project itself is still created: one missing clone must not cost the
    // whole workspace.
    expect(one('SELECT 1 FROM projects WHERE name = ?', 'NVOCC')).toBeTruthy();
  });

  it('skips a member whose account does not exist rather than inventing one', async () => {
    const s = spec();
    s.projects[0].members = [{ email: 'ghost@example.com', role: 'admin' }];
    const report = await applySeedSpec(s);

    expect(one('SELECT 1 FROM users WHERE email = ?', 'ghost@example.com')).toBeFalsy();
    expect(report.entries.find(e => e.kind === 'member' && e.name.includes('ghost'))).toMatchObject({
      action: 'skipped',
    });
  });
});

describe('applySeedSpec run twice', () => {
  it('changes nothing the second time', async () => {
    await applySeedSpec(spec());
    const before = {
      projects: many('SELECT * FROM projects'),
      repos: many('SELECT * FROM repos'),
      members: many('SELECT * FROM project_members'),
      labels: many('SELECT * FROM labels'),
      workflows: many('SELECT id, name FROM workflows'),
    };

    const report = await applySeedSpec(spec());

    expect({
      projects: many('SELECT * FROM projects'),
      repos: many('SELECT * FROM repos'),
      members: many('SELECT * FROM project_members'),
      labels: many('SELECT * FROM labels'),
      workflows: many('SELECT id, name FROM workflows'),
    }).toEqual(before);
    expect(report.created).toBe(0);
    expect(report.entries.every(e => e.action === 'present')).toBe(true);
  });

  it('leaves a setting changed in the UI alone, and reports the disagreement instead', async () => {
    await applySeedSpec(spec());
    const p = one<any>('SELECT id FROM projects WHERE name = ?', 'NVOCC')!;
    run('UPDATE projects SET prefix = ?, max_concurrent = ? WHERE id = ?', 'NVO', 8, p.id);

    const report = await applySeedSpec(spec());

    const after = one<any>('SELECT * FROM projects WHERE id = ?', p.id)!;
    expect(after.prefix).toBe('NVO');
    expect(after.max_concurrent).toBe(8);
    expect(report.entries.find(e => e.kind === 'project')!.detail).toContain('prefix');
  });

  it('adds only what is new when the file grows a repo', async () => {
    const first = spec();
    first.projects[0].repos = [{ path: backend }];
    await applySeedSpec(first);
    expect(many('SELECT 1 FROM repos')).toHaveLength(1);

    const report = await applySeedSpec(spec());

    expect(many<any>('SELECT name FROM repos ORDER BY name').map(r => r.name)).toEqual([
      'nvocc-backend',
      'nvocc-frontend',
    ]);
    expect(report.entries.filter(e => e.kind === 'repo' && e.action === 'created').map(e => e.name)).toEqual([
      'NVOCC/nvocc-frontend',
    ]);
  });
});

describe('a dry run', () => {
  it('reports what it would create and writes nothing', async () => {
    const report = await applySeedSpec(spec(), { dryRun: true });

    expect(many('SELECT 1 FROM projects')).toEqual([]);
    expect(many('SELECT 1 FROM repos')).toEqual([]);
    expect(report.dryRun).toBe(true);
    expect(report.created).toBeGreaterThan(0);
  });
});

describe('exportMasterData', () => {
  it('round-trips: what it writes rebuilds the same workspace', async () => {
    await applySeedSpec(spec());
    const text = exportMasterData();

    for (const t of ['labels', 'project_members', 'repos', 'tasks', 'workflows', 'projects']) run(`DELETE FROM ${t}`);
    await applySeedSpec(parseSeedSpec(text));

    const p = one<any>('SELECT * FROM projects WHERE name = ?', 'NVOCC')!;
    expect(p.prefix).toBe('NV');
    expect(p.max_concurrent).toBe(3);
    expect(p.root_path).toBe(path.resolve(TMP));
    expect(many<any>('SELECT name FROM repos ORDER BY name').map(r => r.name)).toEqual([
      'nvocc-backend',
      'nvocc-frontend',
    ]);
    expect(many<any>('SELECT name, color FROM labels')).toEqual([{ name: 'backend', color: '#112233' }]);
    expect(one('SELECT 1 FROM project_members WHERE user_id = ?', owner.id)).toBeTruthy();
  });

  it('names the member by email, because ids do not survive the move to another machine', async () => {
    await applySeedSpec(spec());
    expect(exportMasterData()).toContain(owner.email);
    expect(exportMasterData()).not.toMatch(/user_id/);
  });
});

describe('seedMasterData', () => {
  it('says nothing at all when there is no file', async () => {
    expect(await seedMasterData(path.join(TMP, 'absent.yaml'))).toBeNull();
    expect(readSeedFile(path.join(TMP, 'absent.yaml'))).toBeNull();
  });

  it('applies the file it is given and reports which one', async () => {
    const file = path.join(TMP, 'seed.yaml');
    fs.writeFileSync(
      file,
      ['version: 1', 'projects:', '  - name: Cloxy', '    prefix: CLX'].join(String.fromCharCode(10)),
    );

    const report = (await seedMasterData(file))!;

    expect(report.file).toBe(file);
    expect(one('SELECT 1 FROM projects WHERE name = ?', 'Cloxy')).toBeTruthy();
  });
});
