import { beforeEach, describe, expect, it } from 'vitest';
import type { FakeHost } from '../../../test/fakeHost.js';
import { call, install, node, tree } from '../../../test/computerTools.js';

let host: FakeHost;
beforeEach(() => {
  host = install();
});

describe('screen.shot', () => {
  it('returns the image and the size', async () => {
    host.answers['screen.shot'] = { data: 'abc', mediaType: 'image/jpeg', width: 1568, height: 882, scale: 0.6125 };
    const out = await call('screen.shot');
    expect(out.image).toEqual({ data: 'abc', mediaType: 'image/jpeg' });
    expect(out.text).toContain('1568x882 image pixels');
  });
});

describe('ui.tree', () => {
  it('renders nodes in view space with markers and skips offscreen', async () => {
    const s = 1568 / 2560;
    host.answers['ui.tree'] = tree([
      node({ id: 1, role: 'Window', name: 'Mail', w: 2560, h: 1440 }),
      node({ id: 2, depth: 1, name: 'Send', x: 1000, y: 500, w: 200, h: 100, focused: true, enabled: false }),
      node({ id: 3, depth: 1, role: 'Edit', name: 'To', value: 'bob@example.com' }),
      node({ id: 4, depth: 1, name: 'Hidden', offscreen: true }),
    ]);
    const out = (await call('ui.tree')).text.split('\n');
    expect(out[0]).toBe('Window "Mail" (mail, handle 42)');
    expect(out[1]).toBe('#1 Window "Mail" [0,0 1568x882]');
    expect(out[2]).toBe(
      `  #2 Button "Send" [${Math.round(1000 * s)},${Math.round(500 * s)} ${Math.round(200 * s)}x${Math.round(100 * s)}] focused disabled`,
    );
    expect(out[3]).toContain('value="bob@example.com"');
    expect(out.join('\n')).not.toContain('Hidden');
  });

  it('honours include_offscreen and the truncated line', async () => {
    host.answers['ui.tree'] = tree([node({ id: 4, name: 'Hidden', offscreen: true })], true);
    const out = (await call('ui.tree', { include_offscreen: true, max: 5 })).text;
    expect(out).toContain('Hidden');
    expect(out).toContain('(truncated at 5 nodes)');
  });
});

describe('ui.find', () => {
  it('renders matches', async () => {
    host.answers['ui.find'] = { nodes: [node({ id: 9, name: 'Send' })] };
    expect((await call('ui.find', { text: 'send' })).text).toBe('#9 Button "Send" [0,0 61x31]');
  });

  it('says so when nothing matches', async () => {
    host.answers['ui.find'] = { nodes: [] };
    expect((await call('ui.find', { text: 'zzz' })).text).toBe(
      'No control named like "zzz" is on the foreground window.',
    );
  });
});
