import type { Chapter, Story } from "../types";
import { hasUnchecked, settleStatus } from "./issues";

/** 章の中身のうち、書き直すと変わるもの */
const CHAPTER_KEYS = ["body", "sceneDone", "digest", "proofread", "sceneProofread", "issues"] as const;
/**
 * 話(物語)の中身のうち、作り直すと変わるもの。
 * 本文への指摘(corrections)と影響の確認の結果(impact)は、その本文に対するものなので、本文と一緒に残し、一緒に入れ替える。
 */
const STORY_KEYS = ["title", "tagline", "genre", "synopsis", "characters", "bible", "chapters", "status", "corrections", "impact"] as const;

const pick = <T extends object, K extends keyof T>(x: T, keys: readonly K[]): Pick<T, K> =>
  structuredClone(Object.fromEntries(keys.map((k) => [k, x[k]])) as Pick<T, K>);

const complete = (c: Chapter) => c.beats.length > 0 && c.sceneDone >= c.beats.length;

/** 話を作り直す前に、今の内容を「1つ前」として残す。書きかけで止めたものでは、残してある完成版を上書きしない */
export function keepStory(s: Story) {
  if (!s.chapters.some((c) => c.body)) return;
  if (s.previous && !s.chapters.every(complete)) return;
  s.previous = pick(s, STORY_KEYS);
  // 1つ前のさらに前までは残さない
  for (const c of s.previous.chapters) {
    delete c.previous;
    delete c.previousScenes;
  }
}

/** 今の内容と1つ前を入れ替える(もう一度呼ぶと元に戻る) */
export function swapStory(s: Story) {
  const prev = s.previous;
  if (!prev) return;
  const now = s.chapters.some((c) => c.body) ? pick(s, STORY_KEYS) : undefined;
  Object.assign(s, structuredClone(prev));
  if (now) s.previous = now;
  else delete s.previous;
}

/** 章を書き直す前に、今の本文を残す */
export function keepChapter(c: Chapter) {
  if (!c.body || (c.previous && !complete(c))) return;
  c.previous = pick(c, CHAPTER_KEYS);
}

export function swapChapter(s: Story, ci: number) {
  const c = s.chapters[ci];
  const prev = c?.previous;
  if (!prev) return;
  const was = hasUnchecked(s);
  c.previous = c.body ? pick(c, CHAPTER_KEYS) : undefined;
  Object.assign(c, structuredClone(prev));
  // 場面ごとの控えは、入れ替える前の本文のもの
  delete c.previousScenes;
  // 決まり事を点検できなかった記録が戻ることも、なくなることもある
  settleStatus(s, was);
}
