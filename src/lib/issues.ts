// 校閲の指摘の修正案を本文に当てる・元に戻す処理と、指摘の扱い(無視・対応済み)に合わせて話の状態を決める処理。
// 場面の指摘(scene あり)は、その場面の中だけで探して置き換える(同じ文が別の場面にもあるとき、そちらを書き換えないため)。
import type { Chapter, Issue, Story } from "../types";
import { replaceScene, splitScenes, withoutBlankLines } from "./text";

/** 指摘の対象の本文(場面の指摘ならその場面、章全体の指摘なら章) */
const scopeOf = (body: string, it: Pick<Issue, "scene">) => (it.scene === undefined ? body : (splitScenes(body)[it.scene] ?? ""));

/** 指摘の対象の本文に、text が何回出てくるか */
export const countInScope = (body: string, it: Pick<Issue, "scene">, text: string) => (text ? scopeOf(body, it).split(text).length - 1 : 0);

function replaceInScope(c: Chapter, it: Issue, from: string, to: string) {
  const next = scopeOf(c.body, it).replace(from, () => to);
  c.body = it.scene === undefined ? next : replaceScene(c.body, it.scene, next);
}

/** 実際に本文に当てる修正案。空行は場面の区切りなので、場面の指摘では取り除く(入れると場面が分かれ、後の場面の番号がずれる) */
export const fixText = (it: Issue) => (it.scene === undefined ? it.replacement : withoutBlankLines(it.replacement.trim()));

/** 当てると本文が変わる修正案があるか(空白だけのもの、引用と同じものは修正案とみなさない) */
export const hasFix = (it: Issue) => !!it.replacement.trim() && fixText(it) !== it.quote;

/** 指摘がどの場面のものか。場面ごとに校閲する前の指摘は、引用の場所から決める。見つからない・その場面がもうないときは -1 */
export function sceneOfIssue(it: Issue, scenes: string[]): number {
  if (it.scene !== undefined) return it.scene < scenes.length ? it.scene : -1;
  const q = it.applied ? it.replacement : it.quote;
  return q ? scenes.findIndex((s) => s.includes(q)) : -1;
}

/** 当てた修正案の、本文での文字列(校閲で自動で当てたものは、モデルの答えのまま入っていることがある) */
export const appliedText = (body: string, it: Issue) => (countInScope(body, it, fixText(it)) ? fixText(it) : it.replacement);

/** 修正案を当てる(引用が何度も出てくるときは最初の箇所)。修正案がなければ何もしない */
export function applyIssue(c: Chapter, i: number) {
  const it = c.issues[i];
  if (!it || !hasFix(it) || !countInScope(c.body, it, it.quote)) return;
  replaceInScope(c, it, it.quote, fixText(it));
  it.applied = true;
}

/** 当てた修正案を元に戻す(直した文が1箇所に決まるときだけ本文を戻す) */
export function revertIssue(c: Chapter, i: number) {
  const it = c.issues[i];
  if (!it) return;
  const text = appliedText(c.body, it);
  if (countInScope(c.body, it, text) === 1) replaceInScope(c, it, text, it.quote);
  it.applied = false;
}

/** 場面ごとの校閲済みかどうか(場面ごとに校閲する前のデータは、章の校閲済みに従う) */
export function sceneProofreadOf(ch: Chapter): boolean[] {
  const n = Math.max(ch.beats.length, splitScenes(ch.body).length);
  return Array.from({ length: n }, (_, i) => ch.sceneProofread?.[i] ?? ch.proofread);
}

/** 決まり事を点検できなかった記録で、まだ「無視する」「対応済みにする」を選んでいないもの */
export const isUnchecked = (it: Issue) => !!it.unchecked && !it.state;

export const hasUnchecked = (s: Story) => s.chapters.some((c) => c.issues.some(isUnchecked));

/** 全部の章・場面を書き終えて校閲も済んでいるか(決まり事を点検できたかは問わない) */
export const isWhole = (s: Story) =>
  s.chapters.length > 0 &&
  s.chapters.every((c) => {
    const n = splitScenes(c.body).length;
    const proofread = c.proofread || (s.form === "short" && sceneProofreadOf(c).slice(0, n).every(Boolean));
    // 短編集・連載の話は、構成の場面が本文にそろっているかもみる(長編の章は、利用者が場面の区切りを自由に変えられるのでみない)
    if (s.form === "short" && n < c.beats.length) return false;
    return n > 0 && c.beats.length > 0 && c.sceneDone >= c.beats.length && proofread;
  });

/** 残りが決まり事の点検のやり直しだけか(要約がなければ、要約と設定資料への反映もやり直す) */
export const onlyUnchecked = (s: Story) => s.bible.generated && isWhole(s) && s.chapters.every((c) => c.digest) && hasUnchecked(s);

/**
 * 校閲や指摘の扱いが変わった後の、話の状態。点検できていない所が残っていれば執筆中、残らず最後までそろっていれば完成にする。
 * was は、変わる前に点検できていない所があったか。なかった話(決まり事を使わない話など)は、ここでは完成にしない
 */
export function settleStatus(s: Story, was: boolean) {
  if (s.status === "done" && hasUnchecked(s)) s.status = "producing";
  else if (was && s.status === "producing" && isWhole(s) && !hasUnchecked(s)) s.status = "done";
}

/** 指摘を「無視する」「対応済みにする」、または要確認に戻す。点検できなかった記録では、点検せずに進めるかどうかの選択になる */
export function setIssueState(s: Story, ci: number, i: number, state: Issue["state"]) {
  const it = s.chapters[ci]?.issues[i];
  if (!it) return;
  const was = hasUnchecked(s);
  if (state) it.state = state;
  else delete it.state;
  if (it.unchecked) settleStatus(s, was);
}
