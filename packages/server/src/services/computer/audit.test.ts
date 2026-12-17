import fs from 'node:fs';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { one, run } from '../../db.js';
import type { ToolExecutionRow } from '../../db/rows.js';
import { z } from '../../validate.js';
import { makeJob, makeUser } from '../../test/fixtures.js';

vi.mock('../claude.js', () => ({
  runClaude: vi.fn(),
  killTree: vi.fn(),
  pidAlive: () => false,
  resolveClaudeBin: () => 'claude',
}));

const audit = await import('./audit.js');
const stop = await import('./stop.js');
const { clearRegistry } = await import('./registry.js');
type AnyTool = import('./registry.js').AnyTool;

const tool: AnyTool = {
  name: 'ui.type',
  description: 'type',
  risk: 'medium',
  input: z.object({}).loose(),
  run: async () => ({ text: 'ok' }),
};

const SECRET = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';

beforeEach(() => {
  for (const t of ['assistant_jobs', 'tool_executions', 'settings']) run(`DELETE FROM ${t}`);
  clearRegistry();
  stop.clear();
});

describe('audit log', () => {
  it('begin writes the decision, reason and a redacted input', () => {
    const job = makeJob(makeUser().id);
    const id = audit.begin(
      job.id,
      tool,
      { text: 'hi', token: SECRET },
      { kind: 'confirm', summary: 'ui.type on "Name"' },
      7,
    );
    const row = one<ToolExecutionRow>('SELECT * FROM tool_executions WHERE id = ?', id)!;
    expect(row).toMatchObject({
      job_id: job.id,
      tool: 'ui.type',
      risk: 'medium',
      decision: 'confirm',
      reason: 'ui.type on "Name"',
      output: '',
      ok: null,
      confirmation_id: 7,
    });
    expect(row.input).not.toContain(SECRET);
    expect(row.input).toContain('redacted');
    const refused = audit.begin(job.id, tool, {}, { kind: 'refused', reason: 'job is waiting' });
    expect(one<ToolExecutionRow>('SELECT * FROM tool_executions WHERE id = ?', refused)!.reason).toBe('job is waiting');
    const allowed = audit.begin(job.id, tool, {}, { kind: 'allow' });
    expect(one<ToolExecutionRow>('SELECT * FROM tool_executions WHERE id = ?', allowed)!.reason).toBe('');
  });

  it('end closes the row with ok, duration and a finished time, redacting and truncating output', () => {
    const job = makeJob(makeUser().id);
    const id = audit.begin(job.id, tool, {}, { kind: 'allow' });
    audit.end(id, { ok: true, output: `got ${SECRET} ${'y'.repeat(5000)}`, imagePath: '/tmp/a.png', durationMs: 42 });
    const row = one<ToolExecutionRow>('SELECT * FROM tool_executions WHERE id = ?', id)!;
    expect(row.ok).toBe(1);
    expect(row.duration_ms).toBe(42);
    expect(row.image_path).toBe('/tmp/a.png');
    expect(row.finished_at).toBeTruthy();
    expect(row.output).not.toContain(SECRET);
    expect(row.output.length).toBeLessThan(4100);
    const failed = audit.begin(job.id, tool, {}, { kind: 'allow' });
    audit.end(failed, { ok: false, output: 'boom', durationMs: 1 });
    expect(one<ToolExecutionRow>('SELECT * FROM tool_executions WHERE id = ?', failed)!.ok).toBe(0);
  });

  it('redacts before truncating so a secret cut by the limit cannot survive', () => {
    const job = makeJob(makeUser().id);
    const id = audit.begin(job.id, tool, {}, { kind: 'allow' });
    const output = 'a'.repeat(3990) + SECRET + 'b'.repeat(5000 - 4030);
    audit.end(id, { ok: true, output, durationMs: 1 });
    expect(one<ToolExecutionRow>('SELECT * FROM tool_executions WHERE id = ?', id)!.output).not.toContain('ghp_');
  });

  it('caps a long input string while keeping the stored input valid JSON', () => {
    const job = makeJob(makeUser().id);
    const id = audit.begin(job.id, tool, { text: 'x'.repeat(10000), n: 1 }, { kind: 'allow' });
    const row = one<ToolExecutionRow>('SELECT * FROM tool_executions WHERE id = ?', id)!;
    const parsed = JSON.parse(row.input) as { text: string; n: number };
    expect(parsed.text).toBe('x'.repeat(2000) + '…[truncated]');
    expect(parsed.n).toBe(1);
  });

  it('saveImage writes the file under the data dir', () => {
    const file = audit.saveImage(3, 9, { data: Buffer.from('png-bytes').toString('base64'), mediaType: 'image/png' });
    expect(file.replace(/\\/g, '/')).toMatch(/assistant\/jobs\/3\/exec-9\.png$/);
    expect(fs.readFileSync(file, 'utf8')).toBe('png-bytes');
    expect(audit.saveImage(3, 10, { data: 'AA==', mediaType: 'image/jpeg' })).toMatch(/exec-10\.jpg$/);
  });

  it('listExecutions returns parsed shapes in order', () => {
    const job = makeJob(makeUser().id);
    const a = audit.begin(job.id, tool, { n: 1 }, { kind: 'allow' });
    const b = audit.begin(job.id, tool, { n: 2 }, { kind: 'allow' });
    audit.end(a, { ok: true, output: 'fine', durationMs: 5 });
    const list = audit.listExecutions(job.id);
    expect(list.map(e => e.id)).toEqual([a, b]);
    expect(list[0]).toMatchObject({ input: { n: 1 }, ok: true, risk: 'medium', decision: 'allow', duration_ms: 5 });
    expect(list[1].ok).toBeNull();
    expect(audit.listExecutions(job.id + 99)).toEqual([]);
  });
});
