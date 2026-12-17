import { describe, expect, it } from 'vitest';
import { COL_GAP, layoutTree, NODE_H, NODE_W, ROW_GAP } from './layout';

// The map's arithmetic: one column per depth, one row per leaf in order, and a
// parent centred on the rows its children took.

const ROW = NODE_H + ROW_GAP;
const COL = NODE_W + COL_GAP;

describe('layoutTree', () => {
  it('puts a lone root at the origin, sized to one card', () => {
    const l = layoutTree({ key: 'root' });
    expect(l.nodes).toEqual([{ node: { key: 'root' }, x: 0, y: 0 }]);
    expect(l.edges).toEqual([]);
    expect([l.width, l.height]).toEqual([NODE_W, NODE_H]);
  });

  it('stacks the children in order in the next column and centres the parent on them', () => {
    const l = layoutTree({ key: 'run', children: [{ key: 'a' }, { key: 'b' }, { key: 'c' }] });
    const at = (key: string) => l.nodes.find(p => p.node.key === key)!;

    expect([at('a').x, at('a').y]).toEqual([COL, 0]);
    expect([at('b').x, at('b').y]).toEqual([COL, ROW]);
    expect([at('c').x, at('c').y]).toEqual([COL, 2 * ROW]);
    expect([at('run').x, at('run').y]).toEqual([0, ROW]);
    expect(l.nodes.map(p => p.node.key)).toEqual(['run', 'a', 'b', 'c']);
    expect(l.edges.map(e => e.key)).toEqual(['run>a', 'run>b', 'run>c']);
    expect([l.width, l.height]).toEqual([2 * NODE_W + COL_GAP, 3 * NODE_H + 2 * ROW_GAP]);
  });

  it('gives a grandchild its own row, so the stage after a checked stage moves down', () => {
    const l = layoutTree({
      key: 'run',
      children: [{ key: 'implement', children: [{ key: 'r1' }, { key: 'r2' }] }, { key: 'test' }],
    });
    const at = (key: string) => l.nodes.find(p => p.node.key === key)!;

    expect(at('r1').y).toBe(0);
    expect(at('r2').y).toBe(ROW);
    expect(at('implement').y).toBe(ROW / 2);
    expect(at('test').y).toBe(2 * ROW);
    expect(at('r1').x).toBe(2 * COL);
  });

  it('draws each edge as an elbow from the parent to the child', () => {
    const l = layoutTree({ key: 'p', children: [{ key: 'c' }] });
    expect(l.edges[0].d).toBe(`M${NODE_W} ${NODE_H / 2}H${NODE_W + COL_GAP / 2}V${NODE_H / 2}H${NODE_W + COL_GAP}`);
  });
});
