// diff-speed: a faster drop-in for makefun-diff 1.0.0 (MIT).
//
// The same patch, byte for byte, by the same rule the house baseline states in its header: lines are cut after every
// "\n", the common prefix is kept, then the common suffix of what is left, and between them Myers's greedy search
// keeps on each diagonal the path reaching furthest into the old text, taking the deletion when a deletion and an
// insertion reach the same point, never moving past either text's end, pruning no edge diagonal, and following every
// run of lines equal in both as far as it goes; the first path to reach both ends is the script. The patch is then
// built exactly as makefun-diff builds it: one header line, hunks of up to 3 kept lines around each change run, runs
// at most 6 kept lines apart sharing a hunk, deletions before insertions in a run, and a "%" line after a line that
// ends its text with no newline.
//
// Where the baseline spends its time is the search: it builds a fresh path object (and a linked list of components)
// for every (d, k) step of the search, millions of allocations per case. This module does none of that:
//
//   - lines are interned once to integer ids (a Map per text, shared by both texts, so equal lines share one id and
//     the search compares integers, never strings). A line with its "\n" and the same line without it are different
//     ids, so the interning keeps two maps: one for lines that end in "\n", one for the single last line when it
//     does not. The id also remembers the line's text, for the patch.
//   - the search keeps only the furthest x per diagonal, in one flat Int32Array trace (row d starts at d*d and
//     holds 2d+1 entries), and the script is recovered by walking that trace back from the end with the same
//     deletion-preferred choice the forward search made. No object is allocated anywhere in the search.
//   - the patch is written as pieces into one array and joined once, so no per-line string is built.

/** The patch's first word, and the kept lines a hunk shows before and after each change run. */
const FORMAT = 'makefun-diff/1';
const CONTEXT = 3;

/** The op of a kept, a deleted and an inserted line, as the patch writes them. */
const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/** A diagonal with no path at this depth: 2**30, which no real path ever holds (a path's old position is below N). */
const NO_PATH = 1 << 30;

/**
 * The lines of a text, as interned integer ids, in order. `intern` is shared by the two texts of one case (and by
 * nothing else: every case is answered alone). A line is its text with its "\n" (the last line without one, when the
 * text does not end in one, keeps none), and two lines are equal only when those are the same code units.
 */
function tokenize(text, intern) {
  const parts = text.split('\n');
  const last = parts.length - 1;
  const count = last + (parts[last] !== '' ? 1 : 0);
  const ids = new Int32Array(count);
  const map = intern.map;
  const bare = intern.bare;
  const byId = intern.byId;
  let next = intern.next;
  for (let i = 0; i < last; i++) {
    const s = parts[i];
    let id = map.get(s);
    if (id === undefined) {
      id = next++;
      map.set(s, id);
      byId[id] = `${s}\n`;
    }
    ids[i] = id;
  }
  if (parts[last] !== '') {
    const s = parts[last];
    let id = bare.get(s);
    if (id === undefined) {
      id = next++;
      bare.set(s, id);
      byId[id] = s;
    }
    ids[last] = id;
  }
  intern.next = next;
  return ids;
}

/**
 * The runs of the edit script of a into b: [kind, count] pairs, in order, over the trimmed middle region the caller
 * passes. Myers's greedy search, exactly as the baseline's header states it, over integer line ids. The search keeps
 * only the furthest point per diagonal in two small working rows (the previous row is read, the current row written),
 * and the whole V trace in one flat array kept only for the backtrack, so the script is recovered by walking it back
 * from the end with the same deletion-preferred choice the forward search made. No object is allocated anywhere in
 * the search. The trace stores s = x + 1 (lines consumed in the old text) in a Uint16Array when both texts are short
 * enough for it, an Int32Array otherwise, so the trace costs half the memory traffic on the cases this runs on.
 */
function middleRuns(a, b) {
  const N = a.length;
  const M = b.length;
  if (N === 0 && M === 0) return [];
  const maxD = N + M;
  // The trace, one flat array (row d at d*d), written sequentially and never read by the forward pass: the forward
  // pass reads the small previous row instead. Grown by 4x so the copies stay small.
  const use16 = N < 65535 && M < 65535;
  const TRACE_NOP = use16 ? 65535 : 1 << 30;
  let V = use16 ? new Uint16Array(1 << 20) : new Int32Array(1 << 20);
  const ensure = (need) => {
    if (need <= V.length) return;
    let grown = V.length;
    while (grown < need) grown *= 4;
    const next = use16 ? new Uint16Array(grown) : new Int32Array(grown);
    next.set(V);
    V = next;
  };
  // The working rows: the previous row is read, the current row written, both at index k + maxD so the reads stay in
  // two small arrays instead of the trace's tens of megabytes. A stored value is x, the furthest old line consumed
  // (-1 for none); NO_PATH is 2**30, which fails both candidate checks on its own: a deletion needs rm + 1 < N and
  // an insertion needs ad - k < M, and 2**30 passes neither.
  let prev = new Int32Array(2 * maxD + 3);
  let cur = new Int32Array(2 * maxD + 3);
  const off = maxD + 1;

  // d = 0: the snake from (-1, -1) on diagonal 0.
  let x = -1;
  let y = -1;
  while (x + 1 < N && y + 1 < M && a[x + 1] === b[y + 1]) {
    x++;
    y++;
  }
  prev[off] = x;
  V[0] = x + 1;
  let D = 0;
  let K = 0;
  if (!(x + 1 >= N && y + 1 >= M)) {
    let done = false;
    for (let d = 1; d <= maxD && !done; d++) {
      const offCur = d * d;
      ensure(offCur + 2 * d + 1);
      const W = V;
      const P = prev;
      const C = cur;
      let rmIdx = off - d - 1;
      let adIdx = off - d + 1;
      let curIdx = offCur;
      let wIdx = off - d;
      for (let k = -d; k <= d; k += 2) {
        const rm = k > -d ? P[rmIdx] : NO_PATH;
        const ad = k < d ? P[adIdx] : NO_PATH;
        // The deletion's furthest point is rm + 1, the insertion's is ad; the deletion wins the tie. Either is -2
        // when its move is impossible, so the further of the two is the choice, and Math.max takes it without a
        // branch the predictor cannot learn (the choice is near 50/50).
        const byDel = rm + 1 < N ? rm + 1 : -2;
        const byIns = ad - k < M ? ad : -2;
        // Either candidate is at least -1 when it exists (-1: an insertion from a path that consumed no old line
        // yet), and both are -2 when neither does, so xx > -2 is exactly "a path exists".
        let xx = Math.max(byDel, byIns);
        if (xx > -2) {
          let yy = xx - k;
          while (xx + 1 < N && yy + 1 < M && a[xx + 1] === b[yy + 1]) {
            xx++;
            yy++;
          }
          C[wIdx] = xx;
          W[curIdx] = xx + 1;
          if (xx + 1 >= N && yy + 1 >= M) {
            D = d;
            K = k;
            done = true;
            break;
          }
        } else {
          C[wIdx] = NO_PATH;
          W[curIdx] = TRACE_NOP;
        }
        rmIdx += 2;
        adIdx += 2;
        curIdx += 2;
        wIdx += 2;
      }
      const tmp = prev;
      prev = cur;
      cur = tmp;
    }
    if (!done) throw new Error('diff-speed: the search ended without reaching both ends');
  }

  // Walk the trace back from (D, K): at each depth the step before the snake is the same deletion-preferred choice
  // the forward search made, and the snake is the run of lines the search then followed. The trace holds s = x + 1,
  // so a stored rm is the deletion's x + 1 and a stored ad is the insertion's x + 1.
  const rev = [];
  let d = D;
  let k = K;
  let s = V[d * d + (k + d)];
  x = s - 1;
  while (d > 0) {
    const offPrev = (d - 1) * (d - 1);
    const rmS = k > -d ? V[offPrev + (k - 1 + d - 1)] : TRACE_NOP;
    const adS = k < d ? V[offPrev + (k + 1 + d - 1)] : TRACE_NOP;
    const rm = rmS === TRACE_NOP ? NO_PATH : rmS - 1;
    const ad = adS === TRACE_NOP ? NO_PATH : adS - 1;
    const byDel = rm + 1 < N ? rm + 1 : -2;
    const byIns = ad - k < M ? ad : -2;
    let xPre;
    let del;
    if (byDel >= byIns) {
      xPre = rm + 1;
      del = true;
    } else {
      xPre = ad;
      del = false;
    }
    const snake = x - xPre;
    if (snake > 0) rev.push([KEEP, snake]);
    rev.push([del ? DELETE : INSERT, 1]);
    x = del ? rm : ad;
    k = del ? k - 1 : k + 1;
    d--;
  }
  if (x + 1 > 0) rev.push([KEEP, x + 1]);
  rev.reverse();
  const runs = [];
  for (const [kind, count] of rev) {
    const last = runs[runs.length - 1];
    if (last !== undefined && last[0] === kind) last[1] += count;
    else runs.push([kind, count]);
  }
  return runs;
}

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function pushLine(out, op, line) {
  if (line.endsWith('\n')) out.push(op, line);
  else out.push(op, line, '\n%\n');
}

/** makefun-diff's patch of the two interned texts, by the baseline's rule. */
function diffPatch(a, b, byId) {
  const n = a.length;
  const m = b.length;
  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;
  const runs = [];
  if (prefix > 0) runs.push([KEEP, prefix]);
  for (const r of middleRuns(a.subarray(prefix, n - suffix), b.subarray(prefix, m - suffix))) runs.push(r);
  if (suffix > 0) runs.push([KEEP, suffix]);

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const [kind, count] of runs) {
    if (kind === KEEP) {
      o += count;
      p += count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (kind === DELETE) {
      c.dels += count;
      o += count;
      deleted += count;
    } else {
      c.ins += count;
      p += count;
      inserted += count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) pushLine(out, '=', byId[a[at]]);
      for (let i = 0; i < c.dels; i++) pushLine(out, '-', byId[a[c.o + i]]);
      for (let i = 0; i < c.ins; i++) pushLine(out, '+', byId[b[c.p + i]]);
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) pushLine(out, '=', byId[a[at]]);
  }
  return out.join('');
}

/** makefun-diff 1.0.0's answer for one case's input: make.fun's own patch of { old, new }, as one string. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  // One interning per case: every case is answered alone, nothing is kept from one case to the next.
  const intern = { map: new Map(), bare: new Map(), next: 0, byId: [] };
  const a = tokenize(input.old, intern);
  const b = tokenize(input.new, intern);
  return diffPatch(a, b, intern.byId);
}
