// Line diff for showing what an edit changed: old text → new text, like a code review.

export type DiffLine = { type: 'same' | 'add' | 'del'; text: string };
export type DiffRow = DiffLine | { type: 'fold'; count: number };

/** Past this many compared line pairs, the texts are shown as all removed then all added (still exact, less fine). */
const MAX_CELLS = 2_000_000;

function lines(text: string): string[] {
  if (text === '') return [];
  const out = text.split(/\r?\n/);
  if (out[out.length - 1] === '') out.pop(); // a final newline does not make an extra empty line
  return out;
}

/** The lines of `before` and `after`, each kept, removed or added (a longest common subsequence diff). */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = lines(before);
  const b = lines(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  const head: DiffLine[] = a.slice(0, start).map((text) => ({ type: 'same', text }));
  const tail: DiffLine[] = a.slice(endA).map((text) => ({ type: 'same', text }));
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  return [...head, ...diffMiddle(midA, midB), ...tail];
}

function diffMiddle(a: string[], b: string[]): DiffLine[] {
  const removed = a.map((text): DiffLine => ({ type: 'del', text }));
  const added = b.map((text): DiffLine => ({ type: 'add', text }));
  if (a.length === 0 || b.length === 0 || (a.length + 1) * (b.length + 1) > MAX_CELLS) return [...removed, ...added];
  const width = b.length + 1;
  // length[i][j]: longest common subsequence of a[i..] and b[j..]
  const length = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      length[i * width + j] =
        a[i] === b[j] ? length[(i + 1) * width + j + 1]! + 1 : Math.max(length[(i + 1) * width + j]!, length[i * width + j + 1]!);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push({ type: 'same', text: a[i]! });
      i += 1;
      j += 1;
    } else if (length[(i + 1) * width + j]! >= length[i * width + j + 1]!) {
      out.push({ type: 'del', text: a[i]! });
      i += 1;
    } else {
      out.push({ type: 'add', text: b[j]! });
      j += 1;
    }
  }
  while (i < a.length) out.push({ type: 'del', text: a[i++]! });
  while (j < b.length) out.push({ type: 'add', text: b[j++]! });
  return out;
}

/** Keeps `context` unchanged lines around each change and folds longer unchanged runs into one row. */
export function foldUnchanged(diff: DiffLine[], context = 3): DiffRow[] {
  const near = diff.map(() => false);
  diff.forEach((line, index) => {
    if (line.type === 'same') return;
    for (let k = Math.max(0, index - context); k <= Math.min(diff.length - 1, index + context); k += 1) near[k] = true;
  });
  const rows: DiffRow[] = [];
  let folded = 0;
  diff.forEach((line, index) => {
    if (near[index]) {
      if (folded) rows.push({ type: 'fold', count: folded });
      folded = 0;
      rows.push(line);
    } else {
      folded += 1;
    }
  });
  if (folded) rows.push({ type: 'fold', count: folded });
  return rows;
}

/** Lines added and removed by a diff. */
export function diffCounts(diff: DiffLine[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of diff) {
    if (line.type === 'add') added += 1;
    else if (line.type === 'del') removed += 1;
  }
  return { added, removed };
}
