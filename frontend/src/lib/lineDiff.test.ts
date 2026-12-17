import { describe, expect, it } from 'vitest';
import { diffCounts, diffLines, foldUnchanged } from './lineDiff';

describe('diffLines', () => {
  it('keeps, removes and adds lines like a code review', () => {
    const diff = diffLines('a\nb\nc\n', 'a\nB\nc\nd\n');
    expect(diff).toEqual([
      { type: 'same', text: 'a' },
      { type: 'del', text: 'b' },
      { type: 'add', text: 'B' },
      { type: 'same', text: 'c' },
      { type: 'add', text: 'd' },
    ]);
    expect(diffCounts(diff)).toEqual({ added: 2, removed: 1 });
  });

  it('shows a new file as all added and an emptied text as all removed', () => {
    expect(diffLines('', 'x\ny')).toEqual([
      { type: 'add', text: 'x' },
      { type: 'add', text: 'y' },
    ]);
    expect(diffLines('x', '')).toEqual([{ type: 'del', text: 'x' }]);
    expect(diffLines('same', 'same')).toEqual([{ type: 'same', text: 'same' }]);
  });

  it('finds the common lines inside a changed block', () => {
    const diff = diffLines('1\nkeep\n2', '3\nkeep\n4');
    expect(diff.filter((l) => l.type === 'same').map((l) => l.text)).toEqual(['keep']);
    expect(diffCounts(diff)).toEqual({ added: 2, removed: 2 });
  });
});

describe('foldUnchanged', () => {
  it('folds long unchanged runs and keeps the context around each change', () => {
    const before = Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n');
    const after = before.replace('line 10', 'line ten');
    const rows = foldUnchanged(diffLines(before, after), 2);
    expect(rows[0]).toEqual({ type: 'fold', count: 8 });
    expect(rows.filter((r) => r.type !== 'fold')).toHaveLength(6); // 2 + removed + added + 2
    expect(rows[rows.length - 1]).toEqual({ type: 'fold', count: 7 });
  });
});

describe('paths in the Changes view', () => {
  it("are shown from the session's folder, whatever the slashes or case", async () => {
    const { shownPath } = await import('../features/claude/ChangesView');
    expect(shownPath('C:\\code\\shop\\src\\app.ts', 'C:\\code\\shop')).toBe('src/app.ts');
    expect(shownPath('c:/Code/Shop/src/app.ts', 'C:\\code\\shop\\')).toBe('src/app.ts');
    expect(shownPath('D:\\other\\notes.md', 'C:\\code\\shop')).toBe('D:\\other\\notes.md');
    expect(shownPath('C:\\code\\shopping\\a.ts', 'C:\\code\\shop')).toBe('C:\\code\\shopping\\a.ts');
    expect(shownPath('src/app.ts', null)).toBe('src/app.ts');
  });
});
