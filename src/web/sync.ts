/**
 * PC の Notos と、ブラウザーで開いた画面とで、作品や進捗を差分だけ送って揃えるための部品。
 * 差分には変更前の値の控え(ハッシュ)を付け、送っている間に別の場所で変わっていた所は上書きしない。
 */

type Path = (string | number)[];

export interface Op {
  p: Path;
  /** 変更前の値のハッシュ */
  h: number;
  /** 値を置き換える */
  v?: unknown;
  /** 値を消す */
  d?: 1;
  /** 文字列の一部を置き換える:[位置, 消す長さ, 入れる文字列] */
  s?: [number, number, string];
  /** 配列の末尾に足す */
  a?: unknown[];
}

type Obj = Record<string, unknown>;
const isObj = (x: unknown): x is Obj => typeof x === "object" && x !== null && !Array.isArray(x);
const keysOf = (x: Obj) => Object.keys(x).filter((k) => x[k] !== undefined);

/** JSON にしたときに同じになるか(undefined の項目はないもの、配列の中の undefined は null として扱う) */
export function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => same(x ?? null, b[i] ?? null));
  if (isObj(a) && isObj(b)) {
    const ka = keysOf(a);
    return ka.length === keysOf(b).length && ka.every((k) => b[k] !== undefined && same(a[k], b[k]));
  }
  return false;
}

/** 項目の順番によらない JSON */
function canonical(x: unknown): string {
  if (Array.isArray(x)) return `[${Array.from(x, (v) => canonical(v ?? null)).join()}]`;
  if (isObj(x)) return `{${keysOf(x).sort().map((k) => `${JSON.stringify(k)}:${canonical(x[k])}`).join()}}`;
  return x === undefined ? "undefined" : JSON.stringify(x);
}

export function hash(x: unknown): number {
  const text = canonical(x);
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return 4294967296 * (2097151 & b) + (a >>> 0);
}

export function diff(prev: unknown, next: unknown, p: Path = [], out: Op[] = []): Op[] {
  if (same(prev, next)) return out;
  if (isObj(prev) && isObj(next)) {
    for (const k of new Set([...keysOf(prev), ...keysOf(next)])) {
      if (next[k] === undefined) out.push({ p: [...p, k], h: hash(prev[k]), d: 1 });
      else diff(prev[k], next[k], [...p, k], out);
    }
    return out;
  }
  if (Array.isArray(prev) && Array.isArray(next)) {
    if (prev.length === next.length) {
      Array.from(next, (x, i) => diff(prev[i] ?? null, x ?? null, [...p, i], out));
      return out;
    }
    // 長さが変わったときは、途中まで当てて並びが壊れないよう、配列ごと1つの変更にする
    if (next.length > prev.length && prev.every((x, i) => same(x, next[i]))) {
      out.push({ p, h: hash(prev), a: next.slice(prev.length) });
      return out;
    }
  }
  if (typeof prev === "string" && typeof next === "string" && next.length > 200) {
    let head = 0;
    const max = Math.min(prev.length, next.length);
    while (head < max && prev[head] === next[head]) head++;
    let tail = 0;
    while (tail < max - head && prev[prev.length - 1 - tail] === next[next.length - 1 - tail]) tail++;
    out.push({ p, h: hash(prev), s: [head, prev.length - head - tail, next.slice(head, next.length - tail)] });
    return out;
  }
  out.push({ p, h: hash(prev), v: next ?? null });
  return out;
}

const UNSAFE = ["__proto__", "constructor", "prototype"];

/** 受け取った差分の形が正しいか。場所は文字列と番号だけにする(配列などを文字列に変えて、確かめをすり抜けられないように) */
export function validOps(x: unknown): x is Op[] {
  const key = (k: unknown) => (typeof k === "string" ? !UNSAFE.includes(k) : Number.isInteger(k) && (k as number) >= 0);
  return Array.isArray(x) && x.every((o) => isObj(o) && Array.isArray(o.p) && o.p.length > 0 && o.p.every(key) && typeof o.h === "number");
}

/** 差分を target に当てる(target を書き換える)。変更前の値が違う所は当てずに、その数を返す */
export function apply(target: object, ops: Op[]): number {
  if (!validOps(ops)) return 1;
  let skipped = 0;
  for (const op of ops) {
    let at: unknown = target;
    for (const k of op.p.slice(0, -1)) at = typeof at === "object" && at !== null && Object.hasOwn(at, k) ? (at as Obj)[k] : undefined;
    const key = op.p[op.p.length - 1] as string;
    if (typeof at !== "object" || at === null) {
      skipped++;
      continue;
    }
    const box = at as Obj;
    const own = Object.hasOwn(box, key) ? box[key] : undefined;
    const old = Array.isArray(at) ? (own ?? null) : own;
    if (hash(old) !== op.h) {
      skipped++;
      continue;
    }
    if (op.d) delete box[key];
    else if (op.s) box[key] = (old as string).slice(0, op.s[0]) + op.s[2] + (old as string).slice(op.s[0] + op.s[1]);
    else if (op.a) box[key] = [...(old as unknown[]), ...op.a];
    else box[key] = op.v;
  }
  return skipped;
}

/**
 * 手元の変更(mine)を残したまま、届いた内容(theirs)を取り込む。
 * bases は、先頭が手元の変更を始めたときの内容、その後が送った途中の内容(届いたかどうかは分からない)。
 * どちらも変えた所は theirs にして、conflict で知らせる。
 */
export function merge(bases: unknown[], mine: unknown, theirs: unknown, conflict: () => void): unknown {
  if (same(mine, theirs)) return theirs;
  if (bases.some((b) => same(b, theirs))) return mine;
  // 送った途中の内容と同じでも、まだ届いていないかもしれないので、手元の変更として扱う
  if (same(bases[0], mine)) return theirs;
  if (isObj(mine) && isObj(theirs)) {
    const out: Obj = {};
    for (const k of new Set([...keysOf(theirs), ...keysOf(mine)])) {
      const v = merge(bases.map((b) => (isObj(b) ? b[k] : undefined)), mine[k], theirs[k], conflict);
      if (v !== undefined) out[k] = v;
    }
    return out;
  }
  if (Array.isArray(mine) && Array.isArray(theirs) && mine.length === theirs.length && bases.every((b) => Array.isArray(b) && b.length === mine.length)) {
    return theirs.map((t, i) => merge(bases.map((b) => (b as unknown[])[i]), mine[i], t, conflict));
  }
  conflict();
  return theirs;
}
