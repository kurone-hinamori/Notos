// 校閲の指摘の修正案を、本文に当てる・元に戻す処理。
// 場面の指摘(scene あり)は、その場面の中だけで探して置き換える(同じ文が別の場面にもあるとき、そちらを書き換えないため)。
import type { Chapter, Issue } from "../types";
import { replaceScene, splitScenes } from "./text";

/** 指摘の対象の本文(場面の指摘ならその場面、章全体の指摘なら章) */
const scopeOf = (body: string, it: Pick<Issue, "scene">) => (it.scene === undefined ? body : (splitScenes(body)[it.scene] ?? ""));

/** 指摘の対象の本文に、text が何回出てくるか */
export const countInScope = (body: string, it: Pick<Issue, "scene">, text: string) => (text ? scopeOf(body, it).split(text).length - 1 : 0);

function replaceInScope(c: Chapter, it: Issue, from: string, to: string) {
  const next = scopeOf(c.body, it).replace(from, () => to);
  c.body = it.scene === undefined ? next : replaceScene(c.body, it.scene, next);
}

/** 修正案を当てる(引用が何度も出てくるときは最初の箇所)。修正案がなければ何もしない */
export function applyIssue(c: Chapter, i: number) {
  const it = c.issues[i];
  if (!it || !it.replacement.trim() || !countInScope(c.body, it, it.quote)) return;
  // 空行は場面の区切りなので、場面の中に入れない(入れると場面が分かれ、後の場面の番号がずれる)
  if (it.scene !== undefined) it.replacement = it.replacement.trim().replace(/\n[ \t　]*\n+/g, "\n");
  replaceInScope(c, it, it.quote, it.replacement);
  it.applied = true;
}

/** 当てた修正案を元に戻す(直した文が1箇所に決まるときだけ本文を戻す) */
export function revertIssue(c: Chapter, i: number) {
  const it = c.issues[i];
  if (!it) return;
  if (countInScope(c.body, it, it.replacement) === 1) replaceInScope(c, it, it.replacement, it.quote);
  it.applied = false;
}
