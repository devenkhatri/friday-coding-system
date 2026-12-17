import { test, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run as exec } from '../../db.js';
import { makeProject, makeRepo } from '../../test/fixtures.js';
import { ALL_STEPS, commandFor, stepInfo } from './steps.js';

// The video_render Health step: available only while some project has a video
// workspace that is not yet set up, and then one node child that names every such
// workspace.

const dirs: string[] = [];
const projects: number[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  for (const id of projects.splice(0)) {
    exec('DELETE FROM repos WHERE project_id = ?', id);
    exec('DELETE FROM projects WHERE id = ?', id);
  }
});

function workspace(): { dir: string } {
  const projectId = makeProject().id;
  projects.push(projectId);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-step-'));
  dirs.push(dir);
  makeRepo(projectId, { name: 'Video workspace', path: dir, role: 'video', roleSource: 'set' });
  return { dir };
}

test('video_render is in the catalogue and unavailable while no workspace needs it', () => {
  assert.ok(ALL_STEPS.includes('video_render'));
  const info = stepInfo('video_render');
  assert.equal(info.available, false);
  assert.match(info.reason, /video workspace/);
  assert.equal(commandFor('video_render'), null);
});

test('video_render is available and names the workspace that needs setting up', () => {
  const { dir } = workspace();
  const info = stepInfo('video_render');
  assert.equal(info.available, true);
  assert.ok(info.terminal.includes(dir));
  const cmd = commandFor('video_render');
  assert.equal(cmd?.cmd, process.execPath);
  assert.ok(cmd?.args.includes(dir));
});

test('video_render is unavailable again once the workspace is ready', () => {
  const { dir } = workspace();
  fs.mkdirSync(path.join(dir, 'node_modules', 'remotion'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'node_modules', '.remotion'), { recursive: true });
  assert.equal(commandFor('video_render'), null);
  assert.equal(stepInfo('video_render').available, false);
});
