import type { Anthology, CharacterSheet, Concept, Entry, EntryKind, SharedCharacter, SharedContext, SharedEntry, Story } from "../types";
import { emptyBible } from "../types";
import { parseForbidden, type ConceptRequest } from "./prompts";
import { parseRules } from "./rules";
import { buildRubyRules, indentParagraphs, withRubies, type AutoRuby } from "./notation";
import { newId, sameName, splitScenes, tail as tailOf } from "./text";
import { keepStory } from "./previous";
import { clearCorrections } from "./correction";

export const ENTRY_KINDS: EntryKind[] = ["places", "items", "terms"];
export const ENTRY_LABEL: Record<EntryKind, string> = { places: "場所", items: "品物", terms: "用語" };

/** カクヨム連載は、連作短編として扱う */
export const isKakuyomu = (a: Anthology) => a.format === "kakuyomu";
export const isSeries = (a: Anthology) => a.mode === "series" || isKakuyomu(a);

/** 連載1回分(=場面)ごとの本文。場面は空行で区切られている */
export function postsOf(e: Story): { title: string; body: string }[] {
  const ch = e.chapters[0];
  if (!ch?.body.trim()) return [];
  return splitScenes(ch.body).map((body, i) => ({ title: ch.sceneTitles?.[i] ?? "", body }));
}

/** 話に付けるルビの一覧。話の設定資料、連載共通、人物の読みの順に優先する */
export function rubyRulesOf(e: Story, a?: Anthology): AutoRuby[] {
  return buildRubyRules([...(e.bible.rubies ?? []), ...(a?.rubies ?? [])], [...(a?.cast ?? []), ...e.bible.characters]);
}

/** 話の初出にルビを付けた、連載1回分ごとの本文 */
export function rubiedPostsOf(a: Anthology, e: Story): { title: string; body: string }[] {
  const rules = rubyRulesOf(e, a);
  const seen = new Set<string>();
  return postsOf(e).map((p) => ({ ...p, body: withRubies(p.body, rules, seen) }));
}

/** カクヨムに貼り付ける本文(ルビを付け、段落の先頭を下げる) */
export function kakuyomuPostsOf(a: Anthology, e: Story): { title: string; body: string }[] {
  return rubiedPostsOf(a, e).map((p) => ({ ...p, body: indentParagraphs(p.body) }));
}

/** 話に出演する共通の登場人物 */
export function castOf(a: Anthology, e: Story): SharedCharacter[] {
  const ids = e.castIds ?? [];
  return (a.cast ?? []).filter((c) => ids.includes(c.id));
}

/** 共通の場所・品物・用語(種類つき) */
export function sharedEntries(a: Anthology): { kind: EntryKind; entry: SharedEntry }[] {
  return ENTRY_KINDS.flatMap((kind) => (a.shared?.[kind] ?? []).map((entry) => ({ kind, entry })));
}

/** 共通の設定が登場する最初の話の位置(0始まり)。未設定や、その話が削除されている場合は最初の話。 */
export function firstEpisodeOf(a: Anthology, entry: SharedEntry): number {
  const i = entry.fromEpisodeId ? a.episodes.findIndex((e) => e.id === entry.fromEpisodeId) : 0;
  return Math.max(0, i);
}

/** 他の話で使われている名前(共通の登場人物を除く)。同名の別人を避けるために使う。 */
function usedNames(a: Anthology, index: number): string[] {
  const cast = a.cast ?? [];
  const names = new Set<string>();
  a.episodes.forEach((e, i) => {
    if (i === index) return;
    for (const c of [...e.characters, ...e.bible.characters]) {
      if (c.name?.trim() && !cast.some((x) => sameName(x.name, c.name))) names.add(c.name.trim());
    }
  });
  return [...names];
}

/**
 * index 番目の話を考える・書くときに渡す共有情報を作る。
 * 連作短編では、共通の設定の経緯とこれまでの話の流れを、その話より前の分だけ含める。
 */
export function sharedContextFor(a: Anthology, index: number): SharedContext {
  const series = isSeries(a);
  const earlier = new Set(a.episodes.slice(0, index).map((e) => e.id));
  const order = (id: string) => a.episodes.findIndex((e) => e.id === id);
  const historyText = (history: { episodeId: string; text: string }[]) =>
    series
      ? history
          .filter((h) => earlier.has(h.episodeId))
          .sort((x, y) => order(x.episodeId) - order(y.episodeId))
          // 話数を書くと、あらすじや本文に「第1話で」と出てしまうので、古い順の番号だけを付ける
          .map((h, k) => `(${k + 1})${h.text}`)
          .join(" ")
      : "";
  const characters = castOf(a, a.episodes[index]).map(({ id: _id, history, ...c }) => ({ ...c, history: historyText(history) }));
  const entries = sharedEntries(a)
    // 登場する話より前の話には渡さない(まだ手に入れていない品物などが出てこないように)
    .filter(({ entry }) => firstEpisodeOf(a, entry) <= index)
    .map(({ kind, entry }) => {
      const acquiring = kind === "items" && entry.acquire === "during" && firstEpisodeOf(a, entry) === index;
      return {
        kind,
        name: entry.name,
        description: entry.description,
        history: historyText(entry.history),
        status: acquiring ? ("acquire" as const) : ("owned" as const),
        acquireAt: acquiring ? (entry.acquireAt ?? "auto") : undefined,
        condition: entry.condition?.trim() || undefined,
      };
    });
  const previous = series
    ? a.episodes
        .slice(0, index)
        .map((e, i) => ({ e, n: i + 1 }))
        .filter(({ e }) => e.title.trim())
        .map(({ e }) => `・「${e.title}」:${(e.chapters[0]?.digest || e.synopsis).slice(0, 160)}`)
        .join("\n")
    : "";
  const e = a.episodes[index];
  const serial = isKakuyomu(a)
    ? {
        index,
        total: a.episodes.length,
        scenes: e.plan.scenes,
        chars: e.plan.charsPerScene,
        prevTail: index > 0 ? tailOf(a.episodes[index - 1].chapters.map((c) => c.body).join("\n"), 600) : undefined,
      }
    : undefined;
  const speechRules = (a.speechRules ?? []).filter((r) => r.who.trim()).map((r) => ({ who: r.who.trim(), bracket: r.bracket }));
  const rules = parseRules(a.rules);
  return { characters, entries, world: a.world ?? "", avoidNames: usedNames(a, index), previous, serial, speechRules, ...(rules.length ? { rules } : {}) };
}

/** index 番目の話のあらすじをガチャ・おまかせで考えるときの条件 */
export function conceptRequestFor(
  a: Anthology,
  index: number,
  prep: { keywords: string[]; note: string; title: string; lines: string[]; forbidden?: string },
): ConceptRequest {
  const e = a.episodes[index];
  return {
    keywords: prep.keywords,
    note: prep.note,
    title: prep.title,
    lines: prep.lines,
    forbidden: parseForbidden(prep.forbidden),
    genre: a.genre,
    avoidTitles: a.episodes.filter((x) => x.id !== e.id && x.title.trim()).map((x) => x.title),
    short: { chars: e.plan.scenes * e.plan.charsPerScene },
    shared: sharedContextFor(a, index),
  };
}

/** あらすじを話に確定させる */
export function applyConcept(e: Story, c: Concept, keywords: string[], note: string, lines: string[], forbidden?: string) {
  Object.assign(e, { ...c, keywords, note, lines, status: "concept" });
  if (forbidden !== undefined) e.forbidden = forbidden.trim() ? forbidden : undefined;
}

/** 話の設定資料・構成・本文を破棄する。concept が true ならあらすじも未決定に戻す(仕込みは残す)。 */
export function resetEpisode(e: Story, concept: boolean) {
  keepStory(e);
  clearCorrections(e);
  e.bible = emptyBible();
  e.chapters = [];
  e.status = "concept";
  delete e.shared;
  delete e.historyKey;
  if (concept) {
    // 決めていたタイトルは、おまかせ生成でそのまま使えるよう仕込みに残す
    Object.assign(e, { title: "", tagline: "", genre: "", synopsis: "", characters: [] });
  }
}

/** 設定資料の人物を共通の登場人物にする */
export function toShared(c: CharacterSheet): SharedCharacter {
  return { ...c, id: newId(), notes: "", history: [] };
}

/** 設定資料の項目を共通の設定にする */
export function toSharedEntry(e: Pick<Entry, "name" | "description">, more: Partial<SharedEntry> = {}): SharedEntry {
  return { name: e.name, description: e.description, notes: "", id: newId(), history: [], ...more };
}

/** 話の経緯を記録する対象(出演する共通の登場人物と、その話までに登場している共通の場所・品物・用語)の名前 */
export function historyTargets(a: Anthology, e: Story): string[] {
  const index = a.episodes.findIndex((x) => x.id === e.id);
  return [
    ...castOf(a, e).map((c) => c.name),
    ...sharedEntries(a)
      .filter((x) => firstEpisodeOf(a, x.entry) <= index)
      .map((x) => x.entry.name),
  ];
}

/** 1話で起きた変化を共通の設定の経緯に記録する(同じ話の記録は置き換える) */
export function recordHistory(a: Anthology, episodeId: string, changes: { name: string; change: string }[]) {
  const targets: { name: string; history: { episodeId: string; text: string }[] }[] = [
    ...(a.cast ?? []),
    ...sharedEntries(a).map((x) => x.entry),
  ];
  for (const t of targets) {
    const hit = changes.find((x) => sameName(x.name, t.name));
    const kept = t.history.filter((h) => h.episodeId !== episodeId);
    t.history.length = 0;
    t.history.push(...kept);
    // 長すぎる経緯は後の話のプロンプトを圧迫するので、上限を設ける
    if (hit) t.history.push({ episodeId, text: hit.change.trim().slice(0, 200) });
  }
}

/** 話の経緯の記録を消す(話を作り直すとき) */
export function clearHistory(a: Anthology, episodeIds: string[]) {
  for (const t of [...(a.cast ?? []), ...sharedEntries(a).map((x) => x.entry)]) {
    const kept = t.history.filter((h) => !episodeIds.includes(h.episodeId));
    t.history.length = 0;
    t.history.push(...kept);
  }
}

/** 未対応の「要確認」が残っているか */
export function hasOpenIssues(e: Story): boolean {
  return e.chapters.some((c) => c.issues.some((it) => !it.applied && !it.state));
}

/**
 * 短編集・カクヨム連載を複製する。設定(共通の登場人物・場所・品物・用語、掲載情報、各話の仕込み)は引き継ぎ、
 * 生成した設定資料・構成・本文と、話ごとの経緯は引き継がない。
 * withConcepts が true なら、各話の概要(タイトル・あらすじ・登場人物)も引き継ぐ。
 */
export function duplicateAnthology(a: Anthology, withConcepts: boolean): Anthology {
  const now = new Date().toISOString();
  const castId = new Map((a.cast ?? []).map((c) => [c.id, newId()]));
  const episodeId = new Map(a.episodes.map((e) => [e.id, newId()]));
  const copy = structuredClone(a);
  copy.id = newId();
  copy.createdAt = now;
  copy.updatedAt = now;
  copy.title = `${a.title}(複製)`;
  // 画像のファイルは元の連載のものなので、引き継がない
  delete copy.art;
  copy.cast = (copy.cast ?? []).map((c) => ({ ...c, id: castId.get(c.id) ?? newId(), history: [] }));
  for (const kind of ENTRY_KINDS) {
    if (!copy.shared?.[kind]) continue;
    copy.shared[kind] = copy.shared[kind]!.map((e) => ({
      ...e,
      id: newId(),
      history: [],
      fromEpisodeId: e.fromEpisodeId ? episodeId.get(e.fromEpisodeId) : undefined,
    }));
  }
  copy.episodes = copy.episodes.map((e) => {
    const x: Story = {
      ...e,
      id: episodeId.get(e.id) ?? newId(),
      createdAt: now,
      updatedAt: now,
      castIds: (e.castIds ?? []).map((id) => castId.get(id)).filter((id): id is string => !!id),
    };
    resetEpisode(x, !withConcepts);
    delete x.previous;
    delete x.corrections;
    return x;
  });
  return copy;
}
