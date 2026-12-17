import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { makeOwner, makeProject, makeUser } from '../../../test/fixtures.js';
import { DATA_DIR } from '../../../env.js';
import { run } from '../../../db.js';
import { call as callAs, install, job } from '../../../test/computerTools.js';

let ownerId = 0;
const call = (name: string, input: Record<string, unknown> = {}) => callAs(name, input, ownerId);
let dir: string;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-fs-'));
  makeProject({ dir });
  ownerId = makeOwner().id;
});
afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  install();
});

const { get } = await import('../registry.js');
const { decide } = await import('../policy.js');
const stop = await import('../stop.js');

describe('fs tools', () => {
  it('lists, reads with max, writes with parents, moves and deletes', async () => {
    const file = path.join(dir, 'a', 'b', 'note.txt');
    expect((await call('fs.write', { path: file, content: 'hello world' })).text).toBe(`Wrote 11 bytes to ${file}.`);
    expect((await call('fs.read', { path: file, max: 5 })).text).toBe('hello');
    expect((await call('fs.list', { path: path.join(dir, 'a') })).text).toBe('b/');
    expect((await call('fs.list', { path: path.join(dir, 'a', 'b') })).text).toBe('note.txt (11 bytes)');
    const moved = path.join(dir, 'moved.txt');
    expect((await call('fs.move', { from: file, to: moved })).text).toBe(`Moved ${file} to ${moved}.`);
    expect(fs.existsSync(moved)).toBe(true);
    expect((await call('fs.delete', { path: moved })).text).toBe(`Deleted ${moved}.`);
    expect(fs.existsSync(moved)).toBe(false);
  });

  it('refuses a non-empty folder and deletes an empty one', async () => {
    fs.mkdirSync(path.join(dir, 'full'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'full', 'x'), 'x');
    await expect(call('fs.delete', { path: path.join(dir, 'full') })).rejects.toThrow(
      'refusing to delete a non-empty folder',
    );
    fs.mkdirSync(path.join(dir, 'empty'));
    await call('fs.delete', { path: path.join(dir, 'empty') });
    expect(fs.existsSync(path.join(dir, 'empty'))).toBe(false);
  });

  it('refuses a file over 5 MB', async () => {
    const big = path.join(dir, 'big.bin');
    fs.writeFileSync(big, Buffer.alloc(5 * 1024 * 1024 + 1));
    await expect(call('fs.read', { path: big })).rejects.toThrow('too large to read');
  });

  it('refuses a path outside the roots with 403', async () => {
    const target = path.join(path.parse(os.homedir()).root, 'friday-not-allowed', 'x.txt');
    await expect(call('fs.write', { path: target, content: 'x' })).rejects.toMatchObject({ status: 403 });
  });

  it('refuses a symlink that leads outside', async () => {
    // The temp folders sit under the home folder, so the escape target is the drive root.
    const link = path.join(dir, 'link');
    fs.symlinkSync(path.parse(os.homedir()).root, link, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(call('fs.list', { path: link })).rejects.toMatchObject({ status: 403 });
    await expect(call('fs.write', { path: path.join(link, 'friday-new.txt'), content: 'x' })).rejects.toMatchObject({
      status: 403,
    });
    expect(fs.existsSync(path.join(path.parse(os.homedir()).root, 'friday-new.txt'))).toBe(false);
  });

  it('refuses a dangling link whose target is outside the roots', async () => {
    const outsideFile = path.join(path.parse(os.homedir()).root, 'friday-dangling-target.txt');
    const link = path.join(dir, 'dangling.txt');
    // Windows accounts often cannot make file symlinks, but a dangling junction is the same case.
    fs.symlinkSync(outsideFile, link, process.platform === 'win32' ? 'junction' : 'file');
    await expect(call('fs.write', { path: link, content: 'x' })).rejects.toMatchObject({ status: 403 });
    expect(fs.existsSync(outsideFile)).toBe(false);
  });

  it('refuses to create through a dangling link in the middle of the path', async () => {
    const outsideDir = path.join(path.parse(os.homedir()).root, 'friday-dangling-dir');
    const link = path.join(dir, 'danglinglink');
    fs.symlinkSync(outsideDir, link, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(call('fs.write', { path: path.join(link, 'sub', 'x.txt'), content: 'x' })).rejects.toMatchObject({
      status: 403,
    });
    expect(fs.existsSync(outsideDir)).toBe(false);
  });
});

describe('who may reach what', () => {
  it('refuses the secret and startup folders with 403, even inside the home folder', async () => {
    const home = os.homedir();
    for (const p of [
      path.join(home, '.ssh', 'id_rsa'),
      path.join(home, '.aws', 'credentials'),
      path.join(home, '.claude', 'settings.json'),
      path.join(home, 'AppData', 'Roaming', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'x.bat'),
      path.join(DATA_DIR, 'friday.db'),
      path.join(DATA_DIR, 'browser-profile', 'Default', 'Cookies'),
    ]) {
      await expect(call('fs.read', { path: p }), p).rejects.toMatchObject({
        status: 403,
        message: 'that folder is off limits',
      });
    }
    await expect(
      call('fs.write', { path: path.join(home, '.ssh', 'authorized_keys'), content: 'x' }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('still reaches a project folder', async () => {
    const file = path.join(dir, 'ok.txt');
    await call('fs.write', { path: file, content: 'fine' });
    expect((await call('fs.read', { path: file })).text).toBe('fine');
  });

  it('gives an admin only the folders of their projects, not the home folder', async () => {
    const admin = makeUser({ role: 'admin' });
    const mine = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-fs-admin-'));
    try {
      const project = makeProject({ dir: mine });
      run('INSERT INTO project_members (project_id, user_id, role) VALUES (?, ?, ?)', project.id, admin.id, 'member');
      await callAs('fs.write', { path: path.join(mine, 'a.txt'), content: 'x' }, admin.id);
      // The sibling project folder of the other owner and the home folder are both out.
      await expect(callAs('fs.read', { path: path.join(dir, 'ok.txt') }, admin.id)).rejects.toMatchObject({
        status: 403,
        message: expect.stringContaining('outside the folders'),
      });
      await expect(callAs('fs.list', { path: os.homedir() }, admin.id)).rejects.toMatchObject({ status: 403 });
    } finally {
      fs.rmSync(mine, { recursive: true, force: true });
    }
  });

  it('gives a member only their own projects and an unknown user nothing', async () => {
    const member = makeUser();
    await expect(callAs('fs.list', { path: dir }, member.id)).rejects.toMatchObject({ status: 403 });
    await expect(callAs('fs.list', { path: dir }, 987654)).rejects.toMatchObject({ status: 403 });
  });

  it('keeps a project whose folder is a secret folder off limits', async () => {
    const owner = makeOwner();
    const home = os.homedir();
    makeProject({ rootPath: path.join(home, '.ssh') });
    makeProject({ rootPath: DATA_DIR });
    for (const p of [path.join(home, '.ssh', 'id_rsa'), path.join(DATA_DIR, 'friday.db')]) {
      await expect(callAs('fs.read', { path: p }, owner.id), p).rejects.toMatchObject({
        status: 403,
        message: 'that folder is off limits',
      });
    }
  });

  it('refuses to move a folder that holds an off-limits one, or onto one', async () => {
    const owner = makeOwner();
    const holdsData = path.dirname(DATA_DIR);
    await expect(callAs('fs.move', { from: os.homedir(), to: path.join(dir, 'h') }, owner.id)).rejects.toMatchObject({
      status: 403,
      message: 'that folder is off limits',
    });
    const file = path.join(dir, 'm.txt');
    fs.writeFileSync(file, 'x');
    await expect(callAs('fs.move', { from: file, to: holdsData }, owner.id)).rejects.toMatchObject({ status: 403 });
    expect(fs.existsSync(file)).toBe(true);
  });

  it.runIf(process.platform === 'win32')('reads a drive-relative script name as the script it is', () => {
    const tool = get('fs.write')!;
    expect(tool.riskOf!(tool.input.parse({ path: 'C:x.ps1', content: '' }))).toBe('high');
    expect(tool.riskOf!(tool.input.parse({ path: 'C:x.txt', content: '' }))).toBe('medium');
  });

  it('decides high for a write of a script file and medium otherwise', async () => {
    const tool = get('fs.write')!;
    const ctx = { ...job(), userId: makeOwner().id, status: 'running' as const };
    stop.clear();
    const decideFor = (name: string) =>
      decide(tool, tool.input.parse({ path: path.join(dir, name), content: 'x' }), ctx);
    for (const name of ['x.ps1', 'X.BAT', 'a.vbs', 'a.exe', 'a.lnk', 'a.sh', 'x.ps1.', 'x.ps1:stream']) {
      expect((await decideFor(name)).kind, name).toBe('confirm');
      expect(tool.riskOf!(tool.input.parse({ path: name, content: '' })), name).toBe('high');
    }
    expect(tool.riskOf!(tool.input.parse({ path: 'notes.txt', content: '' }))).toBe('medium');
    expect((await decideFor('notes.txt')).kind).toBe('allow');
  });
});
