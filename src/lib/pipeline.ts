import type { Bible, BookPlan, Chapter, CharacterSheet, Concept, Entry, EntryKind, FixDraft, FixEdit, ImpactReport, Issue, KakuyomuInfo, Settings, SharedContext, SpeechBracket, Story } from "../types";
import { emptyBible, KAKUYOMU_CATCHCOPY_MAX, KAKUYOMU_FIXED_TAGS, KAKUYOMU_POST_MIN, KAKUYOMU_TAGS_MAX, withFixedTags } from "../types";
import { chat, chatJson, type ChatMessage } from "./ollama";
import {
  biblePrompt,
  bibleUpdatePrompt,
  conceptPrompt,
  consistencyPrompt,
  digestPrompt,
  outlinePrompt,
  proofreadChunkPrompt,
  scenePrompt,
  acquiringEntries,
  castPrompt,
  castChangesPrompt,
  bracketCheckPrompt,
  bracketRuleList,
  bracketSpeakers,
  entriesPrompt,
  forbiddenJudgePrompt,
  forbiddenOf,
  insertLinePrompt,
  rulesCheckPrompt,
  rulesOf,
  kakuyomuPrompt,
  subtitlesPrompt,
  seriesTitlePrompt,
  fixEditsPrompt,
  fixPassagePrompt,
  fixPlanPrompt,
  fixSuggestPrompt,
  impactOutlinePrompt,
  impactPrompt,
  revisionText,
  FIX_MODE_LABEL,
  type ConceptRequest,
} from "./prompts";
import { applyEdits, bodyKey, clearCorrections, findCorrection, strayLatin, keepsLines, locateEdit, modeOf, outlineChanges, applyNotes, sceneOf, sceneOfQuote } from "./correction";
import { changedTermSentences, decideIssue, dropsMention, overlaps, planJudgement, readVerdicts, termsOf, type IssueDecision, type JudgeTarget, type TermSentence } from "./forbidden";
import { hasUnchecked, isUnchecked, sceneProofreadOf, settleStatus } from "./issues";
import { isRuleIssue, quotesInLines, readRuleFindings, ruleLabel, sameBrackets, UNLOCATED } from "./rules";
import {
  forbiddenJudgeSchema,
  ruleIssuesSchema,
  bibleUpdateSchema,
  artCaptionSchema,
  artTranslateSchema,
  artLooksSchema,
  bibleSchema,
  conceptSchema,
  digestSchema,
  issuesSchema,
  proofreadSchema,
  outlineSchema,
  castSchema,
  castChangesSchema,
  bracketCheckSchema,
  entriesSchema,
  kakuyomuSchema,
  subtitlesSchema,
  fixSuggestSchema,
  fixPlanSchema,
  fixPassageSchema,
  impactSchema,
  impactOutlineSchema,
} from "./schemas";
import { normalizeNumbers } from "./numbers";
import { applyProofEdits, type ProofEdit } from "./proofread";
import { keepChapter, keepStory } from "./previous";
import {
  cleanProse,
  countChars,
  decodeByteTokens,
  dialogueLines,
  hasLine,
  lineBracket,
  lineBracketOk,
  lineQuoted,
  joinScenes,
  lineCore,
  linePos,
  replaceScene,
  sameName,
  splitChunks,
  splitScenes,
  withoutBlankLines,
  tail,
} from "./text";

/** パイプラインが物語を読み書きするための窓口(UI 側が保存を担当する)。 */
export interface Ctx {
  settings: Settings;
  signal: AbortSignal;
  get(): Story;
  update(mutator: (draft: Story) => void): void;
  stage(label: string): void;
  stream(text: string): void;
  log(msg: string): void;
}

export type Task =
  | { kind: "all" }
  | { kind: "bible" }
  | { kind: "outline" }
  | { kind: "subtitles" }
  | { kind: "numbers"; index: number | "all"; scene?: number }
  | { kind: "brackets"; index: number; scene?: number }
  | { kind: "chapter"; index: number }
  /** 書き終えた場面を書き直す */
  | { kind: "scene"; index: number; scene: number }
  /** scene を指定すると、その場面だけを校閲する */
  | { kind: "proofread"; index: number | "all"; scene?: number }
  /** 連載の話:本文への指摘(id)に合う直し方を提案してもらう */
  | { kind: "fixSuggest"; id: string }
  /** 連載の話:本文への指摘(id)に沿った修正案を作る(本文には当てない) */
  | { kind: "fixDraft"; id: string }
  /** 連載の話:修正を採用した後に、要約(と共通の設定の経緯)を作り直す */
  | { kind: "refresh" }
  /** 連載の話:前の話の修正(source)と食い違う箇所がないかを確認する */
  | { kind: "impact"; source: ImpactReport["source"] };

function throwIfAborted(ctx: Ctx) {
  if (ctx.signal.aborted) throw new DOMException("中断しました", "AbortError");
}

/** 短編集・連載の話(1章だけの短編)は、執筆も校閲も場面ごとに行う */
const sceneMode = (s: Story) => s.form === "short";

/** 章全体(si 未指定)、または章の中の1場面の本文 */
function scopeText(s: Story, ci: number, si?: number): string {
  const body = s.chapters[ci].body;
  return si === undefined ? body : (splitScenes(body)[si] ?? "");
}

function setScopeText(s: Story, ci: number, si: number | undefined, text: string) {
  const ch = s.chapters[ci];
  ch.body = si === undefined ? text : replaceScene(ch.body, si, text);
}

/** ログなどに出す、章・場面の呼び方 */
export function scopeLabel(s: Story, ci: number, si?: number): string {
  if (si === undefined) return `第${ci + 1}章`;
  return sceneMode(s) ? `場面${si + 1}` : `第${ci + 1}章 場面${si + 1}`;
}

// ---------------------------------------------------------------- 企画(ガチャ)

export async function pullConcept(settings: Settings, req: ConceptRequest, signal?: AbortSignal): Promise<Concept> {
  const c = await chatJson<Concept>(settings, {
    messages: conceptPrompt(req),
    schema: conceptSchema,
    temperature: Math.min(1.1, settings.temperature + 0.25),
    signal,
  });
  return {
    // タイトルを手入力した場合は、モデルが言い換えてもそのタイトルを使う
    title: req.title?.trim() || (c.title?.trim() ?? ""),
    tagline: c.tagline?.trim() ?? "",
    // ジャンルが決まっている場合(短編集の共通のジャンル)は、モデルが言い換えてもそれを使う
    genre: req.genre?.trim() || (c.genre?.trim() ?? ""),
    synopsis: c.synopsis?.trim() ?? "",
    characters: (c.characters ?? []).filter((x) => x.name?.trim()),
  };
}

// ---------------------------------------------------------------- 設定資料

async function stepBible(ctx: Ctx) {
  ctx.stage("設定資料を作成中");
  const raw = await chatJson<Bible>(ctx.settings, {
    messages: biblePrompt(ctx.get()),
    schema: bibleSchema,
    signal: ctx.signal,
    numPredict: 12000,
  });
  ctx.update((s) => {
    s.bible = {
      ...emptyBible(),
      ...raw,
      characters: mergeShared(
        (raw.characters ?? []).map((c) => ({ ...c, notes: "" })),
        s.shared?.characters ?? [],
      ),
      places: mergeSharedEntries("places", raw.places, s.shared),
      items: mergeSharedEntries("items", raw.items, s.shared),
      terms: mergeSharedEntries("terms", raw.terms, s.shared),
      generated: true,
      // 特殊なルビは利用者が決めるものなので、作り直しても残す
      ...(s.bible.rubies ? { rubies: s.bible.rubies } : {}),
    };
  });
  ctx.log("設定資料を作成しました");
}

/** 短編集の共通の登場人物を設定資料の先頭に入れる(同名の人物がいれば共通設定で置き換える)。 */
function mergeShared(chars: CharacterSheet[], shared: (CharacterSheet & { history: string })[]): CharacterSheet[] {
  const fixed = shared.map(({ history, ...c }) => ({ ...c, notes: history ? `これまでの経緯:${history}` : "" }));
  return [...fixed, ...chars.filter((c) => !fixed.some((f) => sameName(f.name, c.name)))];
}

/** 短編集の共通の場所・品物・用語を設定資料の先頭に入れる(同名のものがあれば共通設定で置き換える)。 */
function mergeSharedEntries(kind: EntryKind, list: Omit<Entry, "notes">[] | undefined, shared: SharedContext | undefined): Entry[] {
  const fixed = (shared?.entries ?? [])
    .filter((e) => e.kind === kind)
    .map((e) => ({
      name: e.name,
      description: e.description,
      notes: [
        e.status === "acquire" && "この話の途中で手に入れる(話の始まりでは、まだ誰も持っていない)",
        e.condition && `条件:${e.condition}`,
        e.history && `これまでの経緯:${e.history}`,
      ]
        .filter(Boolean)
        .join(" / "),
    }));
  const own = (list ?? []).filter((e) => !fixed.some((f) => sameName(f.name, e.name))).map((e) => ({ ...e, notes: "" }));
  return [...fixed, ...own];
}

// ---------------------------------------------------------------- 短編集の共通の登場人物

/** 短編集の共通の設定(場所・品物・用語)の案を考える */
export async function generateEntries(
  settings: Settings,
  opts: Parameters<typeof entriesPrompt>[0],
  signal?: AbortSignal,
): Promise<Entry[]> {
  const r = await chatJson<{ entries: { name: string; description: string }[] }>(settings, {
    messages: entriesPrompt(opts),
    schema: entriesSchema,
    temperature: Math.min(1.1, settings.temperature + 0.2),
    signal,
  });
  return (r.entries ?? []).filter((e) => e.name?.trim()).map((e) => ({ name: e.name.trim(), description: e.description ?? "", notes: "" }));
}


/** 短編集の共通の登場人物の案を考える */
export async function generateCast(
  settings: Settings,
  opts: Parameters<typeof castPrompt>[0],
  signal?: AbortSignal,
): Promise<{ world: string; characters: CharacterSheet[] }> {
  const r = await chatJson<{ world: string; characters: CharacterSheet[] }>(settings, {
    messages: castPrompt(opts),
    schema: castSchema,
    temperature: Math.min(1.1, settings.temperature + 0.2),
    signal,
  });
  return {
    world: r.world?.trim() ?? "",
    characters: (r.characters ?? []).filter((c) => c.name?.trim()).map((c) => ({ ...c, notes: "" })),
  };
}

/** 経緯をまとめるときにモデルへ渡す内容(本文・設定資料への追記・対象の名前)の目印 */
export const historyKeyOf = (s: Story, names: string[]) => bodyKey(castChangesPrompt(s, names).map((m) => m.content).join("\n"));

/** 1話の本文から、共通の登場人物に起きた変化を抜き出す */
export async function summarizeCastChanges(ctx: Ctx, names: string[]): Promise<{ name: string; change: string }[]> {
  const r = await chatJson<{ changes: { name: string; change: string }[] }>(ctx.settings, {
    messages: castChangesPrompt(ctx.get(), names),
    schema: castChangesSchema,
    signal: ctx.signal,
    numPredict: 2048,
    temperature: 0.2,
  });
  return (r.changes ?? []).filter((c) => c.name?.trim() && c.change?.trim());
}

// ---------------------------------------------------------------- 章構成

async function stepOutline(ctx: Ctx) {
  ctx.stage(sceneMode(ctx.get()) ? "場面構成を作成中" : "章構成を作成中");
  const plan: BookPlan = ctx.get().plan;
  const raw = await chatJson<{
    chapters: { title: string; plan: string; beats: string[] }[];
    lineScenes?: { line: string; chapter: number; scene: number }[];
    acquireScenes?: { name: string; chapter: number; scene: number }[];
  }>(ctx.settings, {
    messages: outlinePrompt(ctx.get(), plan),
    schema: outlineSchema,
    signal: ctx.signal,
    numPredict: 12000,
  });
  const chapters = (raw.chapters ?? []).filter((c) => c.beats?.length);
  if (!chapters.length) throw new Error("章構成を生成できませんでした");
  ctx.update((s) => {
    keepStory(s);
    // 本文を丸ごと作り直すので、古い本文への指摘・修正案・影響の確認の結果は片付ける(「1つ前」には残る)
    clearCorrections(s);
    s.chapters = chapters.map<Chapter>((c) => ({
      title: c.title.trim(),
      plan: c.plan.trim(),
      beats: c.beats.map((b) => b.trim()),
      body: "",
      sceneDone: 0,
      digest: "",
      proofread: false,
      issues: [],
      lines: [],
      acquire: [],
    }));
    // 使ってほしいセリフを、上から順に登場するように場面へ割り当てる
    orderLines(s, raw.lineScenes ?? []);

    // この話の途中で手に入れる共通の品物について、手に入れる場面を決める
    const last = s.chapters.length - 1;
    for (const item of acquiringEntries(s.shared)) {
      const a = (raw.acquireScenes ?? []).find((x) => sameName(x.name ?? "", item.name));
      let ci = (a?.chapter ?? 0) - 1;
      let si = (a?.scene ?? 0) - 1;
      // 「最後に手に入れる」と指定された場合や、モデルが場面を決めなかった場合は、最後の場面にする
      if (item.acquireAt === "last" || !s.chapters[ci] || si < 0 || si >= s.chapters[ci].beats.length) {
        ci = last;
        si = s.chapters[last].beats.length - 1;
      }
      s.chapters[ci].acquire!.push({ name: item.name, scene: si });
    }
  });
  for (const c of ctx.get().chapters) {
    for (const x of c.acquire ?? []) ctx.log(`「${x.name}」は場面${x.scene + 1}で手に入れます`);
  }
  ctx.log(sceneMode(ctx.get()) ? `全${chapters[0].beats.length}場面の構成を作成しました` : `全${chapters.length}章の構成を作成しました`);
  // カクヨム連載では、場面(=連載1回分)ごとにサブタイトルを付ける
  if (ctx.get().shared?.serial) await stepSubtitles(ctx);
}

/** ci 章 si 場面より後の場面で使うと決めたセリフ */
function laterLines(s: Story, ci: number, si: number): string[] {
  return s.chapters.flatMap((c, i) => (c.lines ?? []).filter((l) => i > ci || (i === ci && l.scene > si)).map((l) => l.text));
}

/** 場面の本文が、指定のセリフの決まりをどれだけ破っているか */
function lineViolations(text: string, lines: string[], later: string[]) {
  const missing = lines.filter((l) => !hasLine(text, l));
  const pos = lines.map((l) => linePos(text, l)).filter((p) => p >= 0);
  const outOfOrder = pos.filter((p, i) => i > 0 && p < pos[i - 1]).length;
  const early = later.filter((l) => hasLine(text, l));
  // 指定した括弧(『』【】など)と違う括弧で書かれているもの
  const wrongBracket = lines.filter((l) => hasLine(text, l) && lineBracketOk(text, l) === false);
  return { missing, outOfOrder, early, wrongBracket, total: missing.length + outOfOrder + early.length + wrongBracket.length };
}

/** 全章を通した場面の並び(章の順・場面の順) */
function sceneSlots(s: Story): { ci: number; si: number }[] {
  return s.chapters.flatMap((c, ci) => c.beats.map((_, si) => ({ ci, si })));
}

/** セリフが割り当てられている場面の通し番号。割り当てがなければ -1 */
function assignedSlot(s: Story, line: string): number {
  const slots = sceneSlots(s);
  for (const [ci, c] of s.chapters.entries()) {
    const hit = c.lines?.find((x) => x.text === line);
    if (hit) return slots.findIndex((x) => x.ci === ci && x.si === hit.scene);
  }
  return -1;
}

/**
 * 使ってほしいセリフを、入力された順番(上から順)に登場するよう場面へ割り当てる。
 * モデルが決めた場面は順番が入れ替わらない範囲で使い、順番が逆のものは直前のセリフと同じ場面に寄せる。
 * モデルが決めなかったものは、前後のセリフの場面の間に等間隔に置く。
 */
export function orderLines(s: Story, proposed: { line: string; chapter: number; scene: number }[]) {
  const lines = s.lines ?? [];
  const slots = sceneSlots(s);
  if (!lines.length || !slots.length) return;
  const want: (number | undefined)[] = lines.map((l) => {
    const a = proposed.find((p) => lineCore(p.line ?? "") === lineCore(l) || p.line?.trim() === l);
    if (!a) return undefined;
    const g = slots.findIndex((x) => x.ci === (a.chapter ?? 0) - 1 && x.si === (a.scene ?? 0) - 1);
    return g >= 0 ? g : undefined;
  });
  // 提案のうち、順番どおりに並ぶ最も多い組(最長の非減少部分列)だけを採用し、残りは決め直す。
  // (1つだけ外れた提案のせいで、後のセリフがすべて最後の場面に押し込まれるのを防ぐ)
  const defined = want.map((g, i) => ({ g, i })).filter((x): x is { g: number; i: number } => x.g !== undefined);
  const len = defined.map(() => 1);
  const from = defined.map(() => -1);
  for (let b = 0; b < defined.length; b++) {
    for (let a = 0; a < b; a++) {
      if (defined[a].g <= defined[b].g && len[a] + 1 > len[b]) {
        len[b] = len[a] + 1;
        from[b] = a;
      }
    }
  }
  const keep = new Set<number>();
  for (let k = len.indexOf(Math.max(0, ...len)); k >= 0; k = from[k]) keep.add(defined[k].i);
  want.forEach((_, i) => {
    if (!keep.has(i)) want[i] = undefined;
  });
  for (let i = 0; i < want.length; i++) {
    if (want[i] !== undefined) continue;
    let j = i;
    while (j < want.length && want[j] === undefined) j++;
    const lo = i > 0 ? want[i - 1]! : 0;
    const hi = j < want.length ? want[j]! : slots.length - 1;
    for (let k = 0; k < j - i; k++) want[i + k] = Math.round(lo + ((k + 1) * (hi - lo)) / (j - i + 1));
    i = j - 1;
  }
  lines.forEach((text, i) => {
    const slot = slots[want[i]!];
    (s.chapters[slot.ci].lines ??= []).push({ text, scene: slot.si });
  });
}

/**
 * 使う場面が決まっていないセリフを、まだ書いていない場面に割り当てる(構成を作った後にセリフを追加した場合)。
 * 上から順に登場するよう、前後のセリフの場面の間に置く。
 */
export function assignLines(s: Story) {
  const lines = s.lines ?? [];
  const body = s.chapters.map((c) => c.body).join("\n");
  const slots = sceneSlots(s);
  // まだ書いていない最初の場面
  const firstOpen = slots.findIndex((x) => x.si >= s.chapters[x.ci].sceneDone);
  if (firstOpen < 0) return;
  lines.forEach((line, i) => {
    if (hasLine(body, line) || assignedSlot(s, line) >= 0) return;
    const before = lines.slice(0, i).map((l) => assignedSlot(s, l)).filter((g) => g >= 0);
    const after = lines.slice(i + 1).map((l) => assignedSlot(s, l)).filter((g) => g >= 0);
    const lo = Math.max(firstOpen, ...before);
    const hi = Math.max(lo, after.length ? Math.min(...after) : slots.length - 1);
    const slot = slots[Math.round((lo + hi) / 2)];
    (s.chapters[slot.ci].lines ??= []).push({ text: line, scene: slot.si });
    // 同じ場面の中でも、入力された順に並べる
    s.chapters[slot.ci].lines!.sort((x, y) => lines.indexOf(x.text) - lines.indexOf(y.text));
  });
}

/** カクヨム連載:場面(=連載1回分)ごとのサブタイトルを作る */
async function stepSubtitles(ctx: Ctx) {
  const ch = ctx.get().chapters[0];
  if (!ch) return;
  ctx.stage("各回のサブタイトルを作成中");
  const r = await chatJson<{ titles: string[] }>(ctx.settings, {
    messages: subtitlesPrompt(ctx.get()),
    schema: subtitlesSchema,
    signal: ctx.signal,
    numPredict: 1024,
  });
  const titles = (r.titles ?? []).map((x) => x.replace(/^[「『]|[」』]$/g, "").trim());
  ctx.update((s) => {
    const c = s.chapters[0];
    c.sceneTitles = c.beats.map((_, i) => titles[i] || c.sceneTitles?.[i] || `${i + 1}`);
  });
  ctx.log(`サブタイトルを作成しました:${ctx.get().chapters[0].sceneTitles!.join(" / ")}`);
}

/** 連載の名前(作品名)の案を考える */
export async function generateSeriesTitles(
  settings: Settings,
  opts: Omit<Parameters<typeof seriesTitlePrompt>[0], "count">,
  signal?: AbortSignal,
): Promise<string[]> {
  const r = await chatJson<{ titles: string[] }>(settings, {
    messages: seriesTitlePrompt({ ...opts, count: 5 }),
    schema: subtitlesSchema,
    temperature: Math.min(1.1, settings.temperature + 0.25),
    signal,
  });
  // 全体を囲む括弧だけを外す(「光あれ」が通った日、のように途中から始まる括弧は残す)
  const titles = (r.titles ?? [])
    .map((x) => x.trim().replace(/^「([^「」]*)」$/, "$1").replace(/^『([^『』]*)』$/, "$1").trim())
    .filter(Boolean);
  return [...new Set(titles)].filter((x) => x !== opts.current.trim());
}

/** 画像生成に渡す英語の説明文を考える */
export async function generateArtCaption(
  settings: Settings,
  messages: ChatMessage[],
  signal?: AbortSignal,
): Promise<{ caption: string; captionJa: string; characters: string[] }> {
  const r = await chatJson<{ caption: string; captionJa: string; characters: string[] }>(settings, { messages, schema: artCaptionSchema, temperature: 0.7, signal });
  const caption = (r.caption ?? "").trim();
  if (!caption) throw new Error("説明文を作れませんでした");
  return { caption, captionJa: (r.captionJa ?? "").trim(), characters: r.characters ?? [] };
}

/** キャラクターシートの外見の説明(人かどうかも判定する) */
export async function generateArtLooks(
  settings: Settings,
  messages: ChatMessage[],
  signal?: AbortSignal,
): Promise<{ caption: string; captionJa: string; human: boolean }> {
  const r = await chatJson<{ caption: string; captionJa: string; human: boolean }>(settings, { messages, schema: artLooksSchema, temperature: 0.7, signal });
  const caption = (r.caption ?? "").trim();
  if (!caption) throw new Error("説明文を作れませんでした");
  return { caption, captionJa: (r.captionJa ?? "").trim(), human: r.human !== false };
}

/** 絵の説明を日本語と英語の間で訳す */
export async function translateArtText(settings: Settings, messages: ChatMessage[], signal?: AbortSignal): Promise<string> {
  const r = await chatJson<{ text: string }>(settings, { messages, schema: artTranslateSchema, temperature: 0.2, signal });
  const text = (r.text ?? "").trim();
  if (!text) throw new Error("訳せませんでした");
  return text;
}

/** カクヨム連載:キャッチコピー・紹介文・タグを考える(上限を超えたら作り直し、それでも超えたら切り詰める) */
export async function generateKakuyomuInfo(
  settings: Settings,
  opts: Omit<Parameters<typeof kakuyomuPrompt>[0], "catchcopyMax" | "tagsMax" | "fixedTags">,
  signal?: AbortSignal,
): Promise<KakuyomuInfo> {
  let last: KakuyomuInfo | null = null;
  const freeTags = KAKUYOMU_TAGS_MAX - KAKUYOMU_FIXED_TAGS.length;
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await chatJson<KakuyomuInfo>(settings, {
      // 「AI本文利用」は固定で付けるので、ガチャで作るのは残りの数だけ
      messages: kakuyomuPrompt({ ...opts, catchcopyMax: KAKUYOMU_CATCHCOPY_MAX, tagsMax: freeTags, fixedTags: KAKUYOMU_FIXED_TAGS }),
      schema: kakuyomuSchema,
      temperature: Math.min(1.1, settings.temperature + 0.1),
      signal,
    });
    const tags = withFixedTags([...new Set((r.tags ?? []).map((t) => t.replace(/[#＃\s　]/g, "")).filter(Boolean))]);
    last = { catchcopy: (r.catchcopy ?? "").trim(), introduction: (r.introduction ?? "").trim(), tags };
    if ([...last.catchcopy].length <= KAKUYOMU_CATCHCOPY_MAX && last.tags.length <= KAKUYOMU_TAGS_MAX) return last;
  }
  return {
    catchcopy: [...last!.catchcopy].slice(0, KAKUYOMU_CATCHCOPY_MAX).join(""),
    introduction: last!.introduction,
    tags: last!.tags.slice(0, KAKUYOMU_TAGS_MAX),
  };
}

// ---------------------------------------------------------------- 本文

/** 直前の本文(章をまたいでもよい)の末尾を返す。 */
function previousTail(story: Story, ci: number): string {
  for (let i = ci; i >= 0; i--) {
    const body = story.chapters[i].body;
    if (body) return tail(body, 900);
  }
  return "";
}

async function writeScene(ctx: Ctx, ci: number, si: number) {
  const { settings } = ctx;
  const label = scopeLabel(ctx.get(), ci, si);
  // 書き終えた場面の書き直し:前後の場面はそのまま残し、その間につながるように書く
  const rewrite = si < ctx.get().chapters[ci].sceneDone;
  const around = (story: Story) => {
    const scenes = splitScenes(story.chapters[ci].body);
    const before = si > 0 ? tail(scenes[si - 1] ?? "", 900) : ci > 0 ? previousTail(story, ci - 1) : "";
    const after = scenes[si + 1] ?? (story.chapters[ci + 1]?.body ? splitScenes(story.chapters[ci + 1].body)[0] : "");
    return { before, after: after ? after.slice(0, 400) + (after.length > 400 ? "…" : "") : "" };
  };
  const target = ctx.get().plan.charsPerScene;
  // この場面で使うと決めたセリフ(上から順)と、後の場面で使うのでこの場面ではまだ使わないセリフ
  const lines = (ctx.get().chapters[ci].lines ?? []).filter((l) => l.scene === si).map((l) => l.text);
  const later = laterLines(ctx.get(), ci, si);
  let scene = "";
  // 目標の約7割に満たない場合は書き足す。カクヨム連載では、1回分が最低文字数に届くまで書き足す
  const serial = !!ctx.get().shared?.serial;
  const enough = serial ? Math.min(KAKUYOMU_POST_MIN, target) : target * 0.7;
  for (let pass = 0; pass < (serial ? 4 : 3); pass++) {
    throwIfAborted(ctx);
    const story = ctx.get();
    const raw = await chat(settings, {
      messages: scenePrompt({
        story,
        ci,
        si,
        target: pass === 0 ? target : Math.max(600, target - countChars(scene)),
        previousTail: scene ? tail(scene, 900) : rewrite ? around(story).before : previousTail(story, ci),
        existingInScene: scene || undefined,
        nextHead: rewrite ? around(story).after || undefined : undefined,
        lines: lines.filter((l) => !hasLine(scene, l)),
        later,
      }),
      signal: ctx.signal,
      numPredict: Math.round(target * 3),
      temperature: settings.temperature,
      onToken: (t) => ctx.stream(scene ? `${scene}\n${t}` : t),
    });
    const text = cleanProse(raw);
    if (!text) continue;
    scene = scene ? `${scene}\n${text}` : text;
    if (countChars(scene) >= enough) break;
  }
  if (!scene) throw new Error("本文を生成できませんでした");

  // 指定のセリフが「すべて入っている」「上から順」「後の場面のセリフを先取りしていない」かを確かめ、
  // 守られていなければ書き直してもらう(最大2回。違反が減った場合だけ採用する)
  for (let attempt = 0; attempt < 2; attempt++) {
    const v = lineViolations(scene, lines, later);
    if (!v.total) break;
    throwIfAborted(ctx);
    ctx.stage(`${label} の指定のセリフを直しています`);
    const raw = await chat(settings, {
      messages: insertLinePrompt(ctx.get(), scene, [...v.missing, ...v.wrongBracket], lines, v.early, ci),
      signal: ctx.signal,
      numPredict: Math.round(scene.length * 2.5) + 512,
      temperature: 0.5,
      onToken: (t) => ctx.stream(t),
    });
    const cand = cleanProse(raw);
    const better = lineViolations(cand, lines, later).total < v.total;
    const sized = cand.length > scene.length * 0.8 && cand.length < scene.length * 1.6;
    // 書き直しで禁止事項の行為を新たに書き込んだ結果は採用しない
    if (cand && better && sized && (await rewriteKeepsForbidden(ctx, ci, scene, cand, false))) scene = cand;
  }
  const left = lineViolations(scene, lines, later);
  if (left.missing.length) ctx.log(`${label}:指定のセリフを入れられませんでした(${left.missing.join(" / ")})`);
  if (left.outOfOrder) ctx.log(`${label}:指定のセリフの順番を直せませんでした`);
  if (left.wrongBracket.length) ctx.log(`${label}:指定と違う括弧で書かれたセリフがあります(${left.wrongBracket.join(" / ")})`);
  if (left.early.length) ctx.log(`${label}:後の場面のセリフを先に使っています(${left.early.join(" / ")})`);

  ctx.update((s) => {
    const ch = s.chapters[ci];
    const done = sceneProofreadOf(ch);
    done[si] = false;
    ch.sceneProofread = done;
    ch.proofread = false;
    if (rewrite) {
      // 書き直す前の場面を「1つ前」として残す
      (ch.previousScenes ??= {})[si] = {
        text: splitScenes(ch.body)[si] ?? "",
        digest: ch.digest,
        issues: structuredClone(ch.issues.filter((x) => x.scene === si)),
      };
      ch.body = replaceScene(ch.body, si, scene);
      ch.issues = ch.issues.filter((x) => x.scene !== si);
    } else {
      ch.body = joinScenes(ch.body, scene);
      ch.sceneDone = si + 1;
      ch.issues = [];
    }
  });
}

async function stepDigest(ctx: Ctx, ci: number) {
  const r = await chatJson<{ digest: string }>(ctx.settings, {
    messages: digestPrompt(ctx.get(), ci),
    schema: digestSchema,
    signal: ctx.signal,
    numPredict: 1024,
    temperature: 0.3,
  });
  ctx.update((s) => {
    s.chapters[ci].digest = (r.digest ?? "").trim() || s.chapters[ci].plan;
  });
}

type BibleUpdate = {
  characters: (Record<string, string> & { name: string })[];
  places: { name: string; description: string; notes: string }[];
  items: { name: string; description: string; notes: string }[];
  terms: { name: string; description: string; notes: string }[];
};

function appendNote(prev: string, add: string): string {
  const a = add?.trim();
  if (!a) return prev;
  if (prev.includes(a)) return prev;
  return prev ? `${prev} / ${a}` : a;
}

/** 本文で判明した新事実を設定資料へ反映する。 */
async function stepBibleSync(ctx: Ctx, ci: number) {
  const r = await chatJson<BibleUpdate>(ctx.settings, {
    messages: bibleUpdatePrompt(ctx.get(), ci),
    schema: bibleUpdateSchema,
    signal: ctx.signal,
    numPredict: 4096,
    temperature: 0.2,
  });
  let added = 0;
  ctx.update((s) => {
    const b = s.bible;
    for (const c of r.characters ?? []) {
      if (!c.name?.trim()) continue;
      const hit = b.characters.find((x) => sameName(x.name, c.name));
      if (hit) hit.notes = appendNote(hit.notes, c.notes);
      else {
        b.characters.push({
          name: c.name, reading: c.reading ?? "", role: c.role ?? "", age: c.age ?? "",
          appearance: c.appearance ?? "", personality: c.personality ?? "", speech: c.speech ?? "",
          background: c.background ?? "", relations: c.relations ?? "", notes: c.notes ?? "",
          bracket: (c.bracket as SpeechBracket | undefined) || undefined,
        });
        added++;
      }
    }
    for (const key of ["places", "items", "terms"] as const) {
      for (const e of r[key] ?? []) {
        if (!e.name?.trim()) continue;
        const hit = b[key].find((x) => sameName(x.name, e.name));
        if (hit) hit.notes = appendNote(hit.notes, e.notes);
        else {
          b[key].push({ name: e.name, description: e.description ?? "", notes: e.notes ?? "" });
          added++;
        }
      }
    }
  });
  if (added) ctx.log(`設定資料に ${added} 件の項目を追加しました`);
}

async function stepChapter(ctx: Ctx, ci: number) {
  // 構成を作った後に追加されたセリフにも、使う場面を割り当てる
  ctx.update((s) => assignLines(s));
  for (;;) {
    throwIfAborted(ctx);
    const ch = ctx.get().chapters[ci];
    if (ch.sceneDone >= ch.beats.length) break;
    const si = ch.sceneDone;
    ctx.stage(
      sceneMode(ctx.get()) ? `場面 ${si + 1}/${ch.beats.length} を執筆中` : `第${ci + 1}章「${ch.title}」 場面 ${si + 1}/${ch.beats.length} を執筆中`,
    );
    await writeScene(ctx, ci, si);
    ctx.log(`${scopeLabel(ctx.get(), ci, si)} を執筆しました`);
  }
  if (!ctx.get().chapters[ci].digest) {
    ctx.stage(`第${ci + 1}章の要約を作成中`);
    await stepDigest(ctx, ci);
    ctx.stage(`第${ci + 1}章の内容を設定資料へ反映中`);
    await stepBibleSync(ctx, ci);
  }
}

// ---------------------------------------------------------------- 校閲

async function proofreadBody(ctx: Ctx, ci: number, si?: number): Promise<number> {
  const body = scopeText(ctx.get(), ci, si);
  const label = scopeLabel(ctx.get(), ci, si);
  const chunks = splitChunks(body);
  const out: string[] = [];
  let changed = 0;
  let skipped = 0;
  let failed = 0;
  const required = ctx.get().lines ?? [];
  const forbidden = forbiddenOf(ctx.get(), ci);
  for (let i = 0; i < chunks.length; i++) {
    throwIfAborted(ctx);
    ctx.stage(`${label}を校閲中 (${i + 1}/${chunks.length})`);
    const original = chunks[i];
    let fixed = original;
    // このかたまりに入っている指定のセリフは、校閲で書き換えさせない
    const protectedLines = required.filter((l) => hasLine(original, l));
    try {
      const r = await chatJson<{ edits?: Partial<ProofEdit>[] }>(ctx.settings, {
        messages: proofreadChunkPrompt(ctx.get().bible, original, protectedLines.map(lineQuoted), forbidden),
        schema: proofreadSchema,
        signal: ctx.signal,
        temperature: 0.2,
        numPredict: Math.round(original.length * 2.5) + 512,
        retries: 2,
      });
      // 禁じた行為を新たに書き込む修正と、禁止事項の語を含む文(在庫の確認など)を消す修正は当てない
      const res = await applyProofEdits(original, r.edits ?? [], protectedLines, (a, b) => rewriteKeepsForbidden(ctx, ci, a, b, true));
      fixed = res.text;
      changed += res.applied;
      skipped += res.skipped;
    } catch (e) {
      if (ctx.signal.aborted) throw e;
      failed++;
    }
    out.push(fixed);
  }
  if (skipped) ctx.log(`${label}:当てられない校閲の修正 ${skipped} 件を見送りました`);
  if (failed) ctx.log(`${label}:${chunks.length} つに分けたうち ${failed} つは、校閲できませんでした`);
  // 場面区切りの空行を保つため、元の空行構造を再現する
  const joined = restoreBlankLines(body, out);
  ctx.update((s) => setScopeText(s, ci, si, joined));
  return changed;
}

/** チャンク分割で失われた空行(場面区切り)を元の本文から復元する。 */
function restoreBlankLines(original: string, chunks: string[]): string {
  const origLines = original.split("\n");
  const newLines = chunks.join("\n").split("\n").filter((l) => l !== "");
  const result: string[] = [];
  let ni = 0;
  for (const line of origLines) {
    if (line === "") result.push("");
    else if (ni < newLines.length) result.push(newLines[ni++]);
  }
  while (ni < newLines.length) result.push(newLines[ni++]);
  return result.join("\n");
}

async function checkConsistency(ctx: Ctx, ci: number, si?: number) {
  const label = scopeLabel(ctx.get(), ci, si);
  const unit = si === undefined ? "章" : "場面";
  ctx.stage(`${label}の設定整合性を点検中`);
  const r = await chatJson<{ issues: { quote: string; problem: string; replacement: string }[] }>(ctx.settings, {
    messages: consistencyPrompt(ctx.get(), ci, si),
    schema: issuesSchema,
    signal: ctx.signal,
    numPredict: 3000,
    temperature: 0.1,
  });
  // 禁止事項の照合:語は判定する箇所を選ぶ手がかりにだけ使い、行為に当たるかはモデルに判定させる
  const verdict = await judgeConsistency(ctx, ci, si, r.issues ?? []);
  let applied = 0;
  let rejected = 0;
  let dropped = 0;
  let kept = 0;
  ctx.update((s) => {
    const ch = s.chapters[ci];
    // 点検する範囲(章全体、または1場面)の本文。修正は範囲の中だけに適用する
    let body = scopeText(s, ci, si);
    const issues: Issue[] = [];
    for (const [k, it] of (r.issues ?? []).entries()) {
      const quote = it.quote?.trim();
      if (!quote || !it.problem?.trim()) continue;
      const decision = verdict.decide(k);
      // 禁止事項を理由に、禁じた行為ではない箇所(在庫の確認など)を消す指摘は、正しい本文を消すことになるので出さない
      if (decision.kind === "mention" && /禁止/.test(it.problem)) {
        dropped++;
        continue;
      }
      // 場面の中には空行を入れない(場面が分かれてしまうため)
      const replacement = si === undefined ? (it.replacement?.trim() ?? "") : withoutBlankLines(it.replacement?.trim() ?? "");
      const occurrences = body.split(quote).length - 1;
      const fixedBody = body.replace(quote, () => replacement);
      // 指定のセリフを書き換えてしまう修正は自動では適用しない
      const keepsLines = (s.lines ?? []).every((l) => !hasLine(body, l) || hasLine(fixedBody, l));
      // 禁じた行為を新たに書き込む修正案は、適用も提案もしない(修正案を空にして指摘だけ残す)
      const breaks = decision.kind === "breaks" ? decision.item : undefined;
      // 判定できなかった修正案と、禁じた行為ではない言及を消す修正案は、自動では当てない(理由の文言は問わない)
      const unsure = decision.kind === "unsure";
      const mention = decision.kind === "mention";
      const canApply = occurrences === 1 && replacement !== "" && replacement !== quote && keepsLines && !breaks && !unsure && !mention;
      if (canApply) {
        body = fixedBody;
        applied++;
      }
      if (breaks) {
        rejected++;
        issues.push({
          quote,
          problem: `${it.problem.trim()}(修正案が禁止事項「${breaks}」に当たるため、修正案を取り消しました)`,
          replacement: "",
          applied: false,
        });
      } else if (mention) {
        kept++;
        issues.push({ quote, problem: `${it.problem.trim()}(禁止事項の行為ではない記述を消す修正なので、自動では直していません)`, replacement, applied: false });
      } else if (unsure) {
        issues.push({ quote, problem: `${it.problem.trim()}(修正案が禁止事項に当たるか判定できなかったため、自動では直していません)`, replacement, applied: false });
      } else issues.push({ quote, problem: it.problem.trim(), replacement, applied: canApply });
    }
    setScopeText(s, ci, si, body);
    // 禁じた行為に当たると判定された文が本文に残っていれば、指摘として残す(同じ箇所の指摘があれば重ねない)
    for (const v of verdict.violations) {
      const at = body.indexOf(v.text);
      if (at < 0) continue;
      const span = { start: at, end: at + v.text.length };
      const covered = issues.some((x) => {
        if (x.applied || !x.quote) return false;
        const q = body.indexOf(x.quote);
        return q >= 0 && overlaps(span, { start: q, end: q + x.quote.length });
      });
      if (covered) continue;
      issues.push({
        quote: v.text.trim(),
        problem: `禁止事項「${v.item}」に当たる行為が書かれています${v.reason ? `(${v.reason})` : ""}。この箇所を直すか、この${unit}を再生成してください。`,
        replacement: "",
        applied: false,
      });
    }
    // この範囲で使うと決めたセリフ
    const mine = (ch.lines ?? []).filter((l) => si === undefined || l.scene === si);
    // 使うと決めたセリフが本文に入っていなければ、指摘として残す
    for (const l of mine) {
      if (!hasLine(body, l.text)) {
        issues.push({
          quote: "",
          problem: `指定したセリフ「${lineCore(l.text)}」が本文に入っていません(場面${l.scene + 1}で使う予定でした)。本文に書き足すか、この${unit}を再生成してください。`,
          replacement: "",
          applied: false,
        });
      }
    }
    // 指定した括弧(『』【】など)と違う括弧で書かれていないか
    for (const l of mine) {
      if (hasLine(body, l.text) && lineBracketOk(body, l.text) === false) {
        issues.push({
          quote: lineCore(l.text),
          problem: `指定したセリフ「${lineCore(l.text)}」が、指定とは違う括弧で書かれています(指定:${lineQuoted(l.text)})。`,
          replacement: "",
          applied: false,
        });
      }
    }
    // 指定したセリフが上から順に登場しているか
    const order = s.lines ?? [];
    const used = mine
      .map((l) => ({ text: l.text, at: linePos(body, l.text), rank: order.indexOf(l.text) }))
      .filter((x) => x.at >= 0)
      .sort((x, y) => x.at - y.at);
    for (let k = 1; k < used.length; k++) {
      if (used[k].rank < used[k - 1].rank) {
        issues.push({
          quote: "",
          problem: `指定したセリフの順番が入れ替わっています。「${lineCore(used[k].text)}」が「${lineCore(used[k - 1].text)}」より後に出てきます。本文を直すか、この${unit}を再生成してください。`,
          replacement: "",
          applied: false,
        });
      }
    }
    if (si === undefined) ch.issues = issues;
    else {
      // 他の場面の指摘は残す。場面ごとに校閲する前の指摘のうち、この場面のものは置き換える
      const stale = (x: Issue) =>
        x.scene === si || (x.scene === undefined && (!x.quote || body.includes(x.quote) || (!!x.replacement && body.includes(x.replacement))));
      ch.issues = [...ch.issues.filter((x) => !stale(x)), ...issues.map((x) => ({ ...x, scene: si }))];
    }
  });
  if (applied) ctx.log(`${label}:矛盾・表記の問題 ${applied} 件を自動修正しました`);
  if (rejected) ctx.log(`${label}:禁止事項に当たる修正案 ${rejected} 件を適用しませんでした`);
  if (kept) ctx.log(`${label}:禁止事項の行為ではない記述を消す修正案 ${kept} 件を、自動では当てませんでした`);
  if (dropped) ctx.log(`${label}:禁止事項に当たらない言及を消す指摘 ${dropped} 件を出しませんでした`);
}

/**
 * 文が禁止事項の行為に当たるかを、モデルに判定させる。
 * 判定できなかった文(呼び出しの失敗、結果がない・id がずれている・violates がない)は unknown になる。
 */
async function judgeForbidden(ctx: Ctx, ci: number, targets: JudgeTarget[]) {
  if (!targets.length) return [];
  try {
    const r = await chatJson<unknown>(ctx.settings, {
      messages: forbiddenJudgePrompt(ctx.get(), ci, targets),
      schema: forbiddenJudgeSchema,
      signal: ctx.signal,
      numPredict: targets.length * 80 + 256,
      temperature: 0.1,
    });
    return readVerdicts(r, targets.length, forbiddenOf(ctx.get(), ci));
  } catch (e) {
    if (ctx.signal.aborted) throw e;
    return readVerdicts(null, targets.length, []);
  }
}

/**
 * before を after に書き換えた結果を、禁止事項の点で採用してよいか。
 * 語を含む文のうち新しく入った・書き換わった文を、語の回数にかかわらず判定させ、
 * 禁じた行為に当たる、または判定できなかった場合は採用しない。keepMentions のときは、語を含む文が消える書き直しも採用しない。
 */
async function rewriteKeepsForbidden(ctx: Ctx, ci: number, before: string, after: string, keepMentions: boolean): Promise<boolean> {
  const terms = termsOf(forbiddenOf(ctx.get(), ci)).map((t) => t.term);
  if (!terms.length) return true;
  if (keepMentions && dropsMention(before, after, terms)) return false;
  const changed = changedTermSentences(before, after, terms);
  if (!changed.length) return true;
  const v = await judgeForbidden(ctx, ci, changed);
  return v.every((x) => x.state === "ok");
}

/** 整合性チェックの指摘と本文について、禁止事項の判定をまとめて行う */
async function judgeConsistency(
  ctx: Ctx,
  ci: number,
  si: number | undefined,
  raw: { quote: string; problem: string; replacement: string }[],
): Promise<{
  /** 指摘の修正案を、禁止事項の点で当ててよいか */
  decide: (k: number) => IssueDecision;
  /** 禁じた行為に当たると判定された本文の文 */
  violations: (TermSentence & { item: string; reason: string })[];
}> {
  const terms = termsOf(forbiddenOf(ctx.get(), ci)).map((t) => t.term);
  const body = scopeText(ctx.get(), ci, si);
  const issues = raw.map((it) => ({ quote: it.quote ?? "", replacement: it.replacement ?? "" }));
  const plan = planJudgement(body, terms, issues);
  if (!terms.length || !plan.targets.length) return { decide: () => ({ kind: "free" }), violations: [] };
  ctx.stage(`${scopeLabel(ctx.get(), ci, si)}の禁止事項を点検中`);
  const v = await judgeForbidden(ctx, ci, plan.targets);
  const violations = plan.sentences.flatMap((x, i) => {
    const r = v[i];
    return r?.state === "violates" ? [{ ...x, item: r.item, reason: r.reason }] : [];
  });
  return { decide: (k) => decideIssue(body, terms, issues[k], k, plan, v), violations };
}

/**
 * 物語全体での決まり事に反する箇所を点検し、指摘(と修正案)として残す。
 * 誤字の校閲と設定との照合には決まり事を渡さない(渡すと、モデルが「村人A」を改名するなどし、確かめる前に当ててしまう)。
 * 代わりに、それらの修正を当て終えた本文を最後にここで点検するので、修正で決まり事が破られても指摘に残る。
 * 名前を付けるなどの修正は、1箇所だけ当てると前後や後の場面の呼び方と食い違うので、自動では当てない。
 * 点検できなければ false を返す。
 */
async function checkRules(ctx: Ctx, ci: number, si: number | undefined, ignored: Issue[]) {
  const rules = rulesOf(ctx.get());
  const body = scopeText(ctx.get(), ci, si);
  // 点検できなかった記録は、点検の結果が出てから外す(途中で止めても、点検が済んだことにならないようにするため)
  const clear = (s: Story) => void (s.chapters[ci].issues = s.chapters[ci].issues.filter((x) => !x.unchecked || x.scene !== si));
  if (!rules.length || !body.trim()) {
    ctx.update(clear);
    return;
  }
  const label = scopeLabel(ctx.get(), ci, si);
  ctx.stage(`${label}の決まり事を点検中`);
  let found: ReturnType<typeof readRuleFindings> = null;
  try {
    found = readRuleFindings(
      await chatJson<unknown>(ctx.settings, {
        messages: rulesCheckPrompt(ctx.get(), ci, si),
        schema: ruleIssuesSchema,
        signal: ctx.signal,
        numPredict: 3000,
        temperature: 0.1,
      }),
      rules,
    );
  } catch (e) {
    if (ctx.signal.aborted) throw e;
  }
  const at = si === undefined ? {} : { scene: si };
  if (!found) {
    // 点検できなかったことを「違反なし」と取り違えないよう、要確認の指摘として残して続ける
    ctx.update((s) => {
      clear(s);
      s.chapters[ci].issues.push({ quote: "", problem: "決まり事を点検できませんでした。もう一度校閲するか、点検せずに進める場合は「無視する」か「対応済みにする」を選んでください。", replacement: "", applied: false, ...at, unchecked: true });
    });
    ctx.log(`${label}:決まり事を点検できませんでした`);
    return;
  }
  const lines = ctx.get().lines ?? [];
  const cores = lines.map(lineCore);
  const hasPriority = lines.some((l) => hasLine(body, l)) || forbiddenOf(ctx.get(), ci).length > 0;
  const hasBracketRules = bracketRuleList(ctx.get()).length > 0;
  const issues: Issue[] = [];
  // 参考に渡した、この場面より前の本文
  const earlier = si === undefined ? "" : splitScenes(ctx.get().chapters[ci].body).slice(0, si).join("\n\n");
  let yielded = 0;
  let elsewhere = 0;
  for (const f of found) {
    // 校閲し直しても、無視した指摘はまた出さない
    if (ignored.some((x) => x.quote === f.quote && x.problem.startsWith(ruleLabel(f.rule)))) continue;
    const located = body.includes(f.quote);
    // 前の場面の本文への指摘(その場面の校閲で点検する)。後の場面の本文は渡していないので、引用が一致しない指摘として扱う
    if (!located && earlier.includes(f.quote)) {
      elsewhere++;
      continue;
    }
    let replacement = f.replacement === f.quote ? "" : f.replacement;
    // 指定のセリフと禁止事項は決まり事より優先するので、それらのために守れない箇所は指摘しない
    const inLines = quotesInLines(body, f.quote, replacement, cores);
    if ((hasPriority && f.conflict) || (inLines.length > 0 && inLines.every(Boolean))) {
      yielded++;
      continue;
    }
    let note = "";
    if (!located) note = UNLOCATED;
    else if (replacement) {
      const next = body.replace(f.quote, () => replacement);
      let why = "";
      if (inLines[0] || !keepsLines(body, next, lines)) why = "指定のセリフを変えてしまう";
      else if (strayLatin(body, replacement)) why = "本文にない英字が混じっている";
      else if (hasBracketRules && !sameBrackets(f.quote, replacement)) why = "セリフの括弧を変えてしまう";
      else if (!(await rewriteKeepsForbidden(ctx, ci, body, next, false))) why = "禁止事項に当たる、または当たるか判定できなかった";
      if (why) note = `修正案が${why}ため、修正案を取り消しました`;
    }
    if (note) replacement = "";
    issues.push({ quote: f.quote, problem: `${ruleLabel(f.rule)}${f.problem || "反しています"}${note ? `(${note})` : ""}`, replacement, applied: false, ...at, ...(located ? {} : { bodyKey: bodyKey(body) }) });
  }
  if (elsewhere) ctx.log(`${label}:前の場面の本文への指摘 ${elsewhere} 件は、ここでは出しませんでした`);
  if (yielded) ctx.log(`${label}:指定のセリフ・禁止事項を優先するため、決まり事の指摘 ${yielded} 件を出しませんでした`);
  ctx.update((s) => {
    clear(s);
    s.chapters[ci].issues.push(...issues);
  });
  if (issues.length) ctx.log(`${label}:決まり事に反する箇所が${issues.length}件あります(修正案は自動では当てていません)`);
}

/** 括弧の点検の指摘か(括弧だけを付け替える修正案) */
const isBracketIssue = (x: Issue) => {
  // 全体が1組の括弧に囲まれた引用だけをみる(「A」と『B』のように、括弧がいくつも並ぶものは除く)
  const inner = (t: string) => {
    const d = dialogueLines(t)[0];
    return d && t === d.open + d.inner + d.close ? d.inner : undefined;
  };
  return x.quote[0] !== x.replacement[0] && inner(x.quote) !== undefined && inner(x.quote) === inner(x.replacement);
};

/**
 * 校閲し直しても残す、無視した指摘(括弧の点検と決まり事)。整合性チェックで指摘が入れ替わる前に取り出しておく。
 * 記録を残さないと、もう一度校閲したときに、無視したことが分からずまた「要確認」に出てしまう。
 */
const ignoredIssues = (s: Story, ci: number, si?: number): Issue[] => s.chapters[ci].issues.filter((x) => (si === undefined || x.scene === si) && keepsIgnored(s, x));

const keepsIgnored = (s: Story, x: Issue) => x.state === "ignored" && (isBracketIssue(x) || isRuleIssue(x.problem, rulesOf(s)));

/** 場面の記録がない以前の指摘のうち、無視したもので引用がこの場面にあるものを、この場面の指摘にする */
function adoptIgnored(s: Story, ci: number, si: number) {
  const body = scopeText(s, ci, si);
  for (const x of s.chapters[ci].issues) if (x.scene === undefined && x.quote && body.includes(x.quote) && keepsIgnored(s, x)) x.scene = si;
}

/** 無視した指摘のうち、引用が今も本文にあるもの(引用がもともと本文と一致しなかったものは、点検したときから本文が変わっていないもの)を戻す */
function restoreIgnored(ctx: Ctx, ci: number, si: number | undefined, ignored: Issue[]) {
  const body = scopeText(ctx.get(), ci, si);
  const keep = ignored.filter((x) => (x.bodyKey ? x.bodyKey === bodyKey(body) : body.includes(x.quote)));
  if (keep.length) ctx.update((s) => void s.chapters[ci].issues.push(...keep));
}

/** 校閲する。決まり事だけ点検できなかったときも校閲済みにし、点検できなかったことは指摘(unchecked)に残す */
async function stepProofread(ctx: Ctx, ci: number, si?: number) {
  if (!scopeText(ctx.get(), ci, si).trim()) return;
  if (si !== undefined) ctx.update((s) => adoptIgnored(s, ci, si));
  const changed = await proofreadBody(ctx, ci, si);
  unifyNumbers(ctx, ci, si);
  const ignored = ignoredIssues(ctx.get(), ci, si);
  const fixedBrackets = await checkBrackets(ctx, ci, si);
  const unchecked = ctx.get().chapters[ci].issues.filter((x) => isUnchecked(x) && x.scene === si);
  await checkConsistency(ctx, ci, si);
  // 整合性チェックで指摘が入れ替わっても、点検できなかった記録は、決まり事の点検が済むまで残す
  if (unchecked.length) ctx.update((s) => void s.chapters[ci].issues.push(...unchecked));
  restoreIgnored(ctx, ci, si, ignored);
  // 括弧の記録は、整合性チェックの指摘として残す。校閲し直しても、無視した修正案はまた出さない
  const fresh = fixedBrackets.filter((x) => !ignored.some((y) => y.quote === x.quote && y.replacement === x.replacement));
  if (fresh.length) ctx.update((s) => void s.chapters[ci].issues.push(...fresh));
  await checkRules(ctx, ci, si, ignored);
  ctx.update((s) => {
    const ch = s.chapters[ci];
    if (si === undefined) {
      ch.proofread = true;
      delete ch.sceneProofread;
    } else {
      const done = sceneProofreadOf(ch);
      done[si] = true;
      ch.sceneProofread = done;
      ch.proofread = done.every(Boolean);
    }
  });
  ctx.log(`${scopeLabel(ctx.get(), ci, si)}を校閲しました(修正:${changed}箇所)`);
}

/** 章を校閲する。短編集・連載の話は場面ごとに校閲する(pendingOnly: まだ校閲していない場面だけ) */
async function proofreadChapter(ctx: Ctx, ci: number, pendingOnly: boolean) {
  if (!sceneMode(ctx.get())) return stepProofread(ctx, ci);
  // 章全体で校閲していたころの指摘は、場面ごとの指摘に置き換える(無視した括弧と決まり事の指摘は、引用のある場面の校閲で引き継ぐ)
  if (!pendingOnly) ctx.update((s) => void (s.chapters[ci].issues = s.chapters[ci].issues.filter((x) => x.scene !== undefined || keepsIgnored(s, x))));
  const n = splitScenes(ctx.get().chapters[ci].body).length;
  for (let si = 0; si < n; si++) {
    if (!pendingOnly || !sceneProofreadOf(ctx.get().chapters[ci])[si]) await stepProofread(ctx, ci, si);
  }
  // どの場面にも引用がなかった記録と、もうない場面の点検できなかった記録は、もう当てはまらない
  if (!pendingOnly) ctx.update((s) => void (s.chapters[ci].issues = s.chapters[ci].issues.filter((x) => x.scene !== undefined && !(x.unchecked && x.scene >= n))));
}

/** 校閲は済んだのに決まり事を点検できなかった所の、点検だけをやり直す(校閲の自動修正を二度かけないため。校閲前の場面は校閲で点検する) */
async function recheckRules(ctx: Ctx, ci: number) {
  if (sceneMode(ctx.get())) {
    // 場面の決まっていない記録は、校閲済みの場面それぞれの記録に置き換える(そのままでは、どの場面の校閲でも片付かない)
    ctx.update((s) => {
      const c = s.chapters[ci];
      const whole = c.issues.find((x) => isUnchecked(x) && x.scene === undefined);
      if (!whole) return;
      const done = sceneProofreadOf(c);
      const missing = splitScenes(c.body).map((_, si) => si).filter((si) => done[si] && !c.issues.some((x) => isUnchecked(x) && x.scene === si));
      c.issues = [...c.issues.filter((x) => !isUnchecked(x) || x.scene !== undefined), ...missing.map((scene) => ({ ...whole, scene }))];
    });
  }
  const ch = ctx.get().chapters[ci];
  const n = splitScenes(ch.body).length;
  const done = sceneProofreadOf(ch);
  for (const { scene } of ch.issues.filter(isUnchecked)) {
    // もうない場面の記録は、点検する本文がないので消える
    if (scene === undefined ? ch.proofread : scene >= n || done[scene]) await checkRules(ctx, ci, scene, ignoredIssues(ctx.get(), ci, scene));
  }
}

/**
 * 数字の表記(漢数字/算用数字)を設定に合わせて統一する。規則による変換なので LLM は使わない。
 * 使ってほしいセリフの中の数字は変えない。
 */
function unifyNumbers(ctx: Ctx, ci: number, si?: number): number {
  const style = ctx.settings.numberStyle ?? "kanji";
  const label = scopeLabel(ctx.get(), ci, si);
  // あわせて、モデルがバイトのまま出力した文字(<0xE3><0x80><0x80> など)を本来の文字に戻す
  const bytes = decodeByteTokens(scopeText(ctx.get(), ci, si));
  const protect = (ctx.get().lines ?? []).map(lineCore);
  const r = normalizeNumbers(bytes.text, style, protect);
  if (!r.count && !bytes.count) return 0;
  ctx.update((s) => setScopeText(s, ci, si, r.text));
  if (bytes.count) ctx.log(`${label}:文字化けしていた文字を${bytes.count}箇所直しました`);
  if (r.count) ctx.log(`${label}:数字の表記を${style === "kanji" ? "漢数字" : "算用数字"}に統一しました(${r.count}箇所)`);
  return r.count + bytes.count;
}

/**
 * 『』など決まった括弧で話す人のセリフが、違う括弧で書かれていれば括弧だけを付け替える(セリフの文字は変えない)。
 * セリフの行はプログラムで取り出し、LLM には1行ずつ話し手だけを判定してもらう。
 * 「」は誰のセリフにも使うので判定を誤りやすく、「」からの付け替えは自動で行わず修正案として残す。
 */
async function checkBrackets(ctx: Ctx, ci: number, si?: number): Promise<Issue[]> {
  const rules = bracketRuleList(ctx.get());
  const label = scopeLabel(ctx.get(), ci, si);
  const text = scopeText(ctx.get(), ci, si);
  const targets = dialogueLines(text);
  if (!rules.length || !targets.length) return [];
  ctx.stage(`${label}のセリフの括弧を点検中`);
  const r = await chatJson<{ lines: { id: number; speaker: string }[] }>(ctx.settings, {
    messages: bracketCheckPrompt(ctx.get(), text),
    schema: bracketCheckSchema(bracketSpeakers(ctx.get())),
    signal: ctx.signal,
    numPredict: targets.length * 40 + 256,
    temperature: 0.1,
  });
  // 使ってほしいセリフで括弧まで指定されているものは、その指定を優先する
  const specified = new Set((ctx.get().lines ?? []).filter((l) => lineBracket(l)).map(lineCore));
  const fixed: Issue[] = [];
  ctx.update((s) => {
    const list = scopeText(s, ci, si).split("\n");
    for (const it of r.lines ?? []) {
      const d = targets[it.id - 1];
      const rule = rules.find((x) => x.name === it.speaker);
      if (!d || !rule || rule.bracket[0] === d.open || specified.has(d.inner)) continue;
      const wrong = `${d.open}${d.inner}${d.close}`;
      // 判定の間に本文が変わっていたら付け替えない
      if (!list[d.line]?.startsWith(wrong)) continue;
      const right = `${rule.bracket[0]}${d.inner}${rule.bracket[1]}`;
      const scene = si === undefined ? {} : { scene: si };
      if (d.open === "「") {
        fixed.push({
          quote: wrong,
          problem: `${rule.name}の言葉に見えます。${rule.bracket}で書く決まりなので、確認してください(違う場合は「無視する」)。`,
          replacement: right,
          applied: false,
          ...scene,
        });
        continue;
      }
      list[d.line] = right + list[d.line].slice(wrong.length);
      fixed.push({
        quote: wrong,
        problem: `${rule.name}は${rule.bracket}で書く決まりなので、括弧を付け替えました。`,
        replacement: right,
        applied: true,
        ...scene,
      });
    }
    if (fixed.some((x) => x.applied)) setScopeText(s, ci, si, list.join("\n"));
  });
  const applied = fixed.filter((x) => x.applied).length;
  const proposed = fixed.length - applied;
  if (applied) ctx.log(`${label}:セリフの括弧を${applied}箇所付け替えました`);
  if (proposed) ctx.log(`${label}:括弧の確認が必要なセリフが${proposed}箇所あります`);
  if (!fixed.length) ctx.log(`${label}:括弧の付け替えが必要なセリフはありませんでした`);
  return fixed;
}

// ---------------------------------------------------------------- 本文への指摘(連載)

/** 話の内容を手元の写しだけで読み書きする窓口(修正案を作るとき、採用するまで本文を変えないため) */
function sandbox(ctx: Ctx, story: Story): Ctx {
  let s = story;
  return {
    ...ctx,
    get: () => s,
    update: (m) => {
      const next = structuredClone(s);
      m(next);
      s = next;
    },
  };
}

function correctionOf(ctx: Ctx, id: string) {
  const c = findCorrection(ctx.get(), id);
  if (!c) throw new Error("指摘が見つかりません(削除された可能性があります)");
  return c;
}

/** 指摘の内容から、直し方をモデルに提案してもらう(利用者が選ぶときの初期値にする) */
async function stepFixSuggest(ctx: Ctx, id: string) {
  const c = correctionOf(ctx, id);
  ctx.stage("直し方を考えています");
  const n = splitScenes(ctx.get().chapters[0]?.body ?? "").length;
  let r: { mode?: string; scene?: number; reason?: string } = {};
  try {
    r = await chatJson<typeof r>(ctx.settings, {
      messages: fixSuggestPrompt(ctx.get(), c),
      schema: fixSuggestSchema,
      signal: ctx.signal,
      numPredict: 512,
      temperature: 0.1,
    });
  } catch (e) {
    if (ctx.signal.aborted) throw e;
  }
  const mode = r.mode === "partial" || r.mode === "scene" || r.mode === "episode" ? r.mode : c.quote.trim() ? "partial" : "episode";
  // 範囲を選んだ指摘は、その場面を書き直す。範囲がなければ、モデルが挙げた場面(なければ最初の場面)
  const scene = c.scene ?? (typeof r.scene === "number" && r.scene >= 1 && r.scene <= n ? r.scene - 1 : undefined);
  ctx.update((s) => {
    const x = findCorrection(s, id);
    if (x) x.suggested = { mode, scene, reason: (r.reason ?? "").trim() };
  });
  ctx.log(`直し方の提案:${FIX_MODE_LABEL[mode]}${mode === "scene" && scene !== undefined ? `(場面${scene + 1})` : ""}${r.reason ? `。${r.reason.trim()}` : ""}`);
}

/**
 * 指摘に沿った修正案を作る(本文には当てない)。
 * まず、あらすじ・構成・設定資料の追記のうち指摘と食い違うものを見直し、修正で正しくなる事実をまとめる。
 * そのうえで、部分修正は選んだ範囲(範囲がなければ、モデルが挙げた箇所)を置き換え、
 * 場面・1話の書き直しは、見直した構成と修正の指示で、いつもの執筆と校閲を手元の写しの上で行う(禁止事項・指定のセリフの決まりも同じ)。
 */
async function stepFixDraft(ctx: Ctx, id: string) {
  const c = correctionOf(ctx, id);
  if (c.state !== "open") throw new Error("この指摘は、すでに対応が終わっています");
  const mode = modeOf(c);
  const story = ctx.get();
  if (!story.chapters[0]?.body.trim()) throw new Error("この話には、まだ本文がありません");
  const label = FIX_MODE_LABEL[mode];

  ctx.stage(`${label}:構成と設定資料を見直し中`);
  let raw: { change?: string; synopsis?: string; plan?: string; beats?: string[]; notes?: { name: string; notes: string }[] } = {};
  try {
    raw = await chatJson<typeof raw>(ctx.settings, {
      messages: fixPlanPrompt(story, c, mode),
      schema: fixPlanSchema,
      signal: ctx.signal,
      numPredict: 4096,
      temperature: 0.2,
    });
  } catch (e) {
    if (ctx.signal.aborted) throw e;
    ctx.log("構成の見直しに失敗したため、構成は変えずに直します");
  }
  const outline = outlineChanges(story, raw);
  const change = raw.change?.trim() || c.note.trim();

  // 写しの上で、見直した構成と修正の指示を入れて書き直す
  const draftStory = structuredClone(story);
  if (outline.synopsis !== undefined) draftStory.synopsis = outline.synopsis;
  if (outline.plan !== undefined) draftStory.chapters[0].plan = outline.plan;
  if (outline.beats) draftStory.chapters[0].beats = [...outline.beats];
  applyNotes(draftStory.bible, outline.notes);
  draftStory.chapters[0].revision = revisionText(c, change);
  const sb = sandbox(ctx, draftStory);

  const base = { ...outline, change, createdAt: new Date().toISOString(), baseKey: bodyKey(story.chapters[0].body) };
  let draft: FixDraft;
  if (mode === "partial") draft = { ...(await partialDraft(sb, c)), ...base, mode };
  else if (mode === "scene") {
    const n = splitScenes(story.chapters[0].body).length;
    const si = Math.min(Math.max(0, sceneOf(c)), n - 1);
    ctx.stage(`${label}:場面${si + 1}を書き直し中`);
    await writeScene(sb, 0, si);
    await stepProofread(sb, 0, si);
    const ch = sb.get().chapters[0];
    draft = { ...base, mode, scene: si, body: ch.body, issues: ch.issues.filter((x) => x.scene === si), sceneProofread: sceneProofreadOf(ch) };
  } else {
    sb.update((s) => {
      const ch = s.chapters[0];
      ch.body = "";
      ch.sceneDone = 0;
      ch.issues = [];
      ch.proofread = false;
      delete ch.sceneProofread;
    });
    const n = sb.get().chapters[0].beats.length;
    for (let si = 0; si < n; si++) {
      throwIfAborted(ctx);
      ctx.stage(`${label}:場面 ${si + 1}/${n} を執筆中`);
      await writeScene(sb, 0, si);
    }
    if (sb.get().shared?.serial && outline.beats) await stepSubtitles(sb);
    for (let si = 0; si < n; si++) await stepProofread(sb, 0, si);
    const ch = sb.get().chapters[0];
    draft = {
      ...base,
      mode,
      body: ch.body,
      issues: ch.issues,
      sceneProofread: sceneProofreadOf(ch),
      ...(ch.sceneTitles && JSON.stringify(ch.sceneTitles) !== JSON.stringify(story.chapters[0].sceneTitles) ? { sceneTitles: ch.sceneTitles } : {}),
    };
  }
  ctx.update((s) => {
    const x = findCorrection(s, id);
    if (x) x.draft = draft;
  });
  const skipped = draft.skipped?.length ? `(当てられなかった箇所 ${draft.skipped.length}件)` : "";
  ctx.log(`${label}の修正案を作りました${skipped}。内容を確かめて、採用するか決めてください`);
}

/** 部分修正の修正案。範囲を選んだ指摘はその範囲だけを、範囲がなければモデルが挙げた箇所を置き換える */
async function partialDraft(ctx: Ctx, c: ReturnType<typeof correctionOf>): Promise<Pick<FixDraft, "body" | "edits" | "skipped">> {
  const story = ctx.get();
  const body = story.chapters[0].body;
  const lines = story.lines ?? [];
  let edits: FixEdit[] = [];
  if (c.quote.trim()) {
    const si = c.scene ?? sceneOfQuote(body, c.quote);
    const scene = splitScenes(body)[si] ?? "";
    if (si < 0 || locateEdit(scene, c.quote, c.offset) < 0) throw new Error("指摘した範囲が本文の中に見つかりません(本文が変わったか、同じ文がいくつもあります)。範囲を選び直してください。");
    ctx.stage("部分修正:選んだ範囲を書き直し中");
    const r = await chatJson<{ replacement?: string }>(ctx.settings, {
      messages: fixPassagePrompt(story, c, scene, lines.filter((l) => hasLine(c.quote, l)).map(lineQuoted)),
      schema: fixPassageSchema,
      signal: ctx.signal,
      numPredict: Math.round(c.quote.length * 3) + 512,
      temperature: 0.4,
    });
    edits = [{ quote: c.quote, replacement: cleanProse(r.replacement ?? ""), scene: si, problem: c.note.trim() }];
  } else {
    ctx.stage("部分修正:直す箇所を探しています");
    const r = await chatJson<{ issues?: { quote: string; problem: string; replacement: string }[] }>(ctx.settings, {
      messages: fixEditsPrompt(story, c),
      schema: issuesSchema,
      signal: ctx.signal,
      numPredict: 4096,
      temperature: 0.2,
    });
    edits = (r.issues ?? [])
      .filter((x) => x.quote?.trim())
      .map((x) => ({ quote: x.quote.trim(), replacement: cleanProse(x.replacement ?? ""), problem: x.problem?.trim() ?? "", scene: sceneOfQuote(body, x.quote.trim()) }));
  }
  const result = applyEdits(body, edits, lines, c.quote.trim() ? c.offset : undefined);
  // 禁止事項:置き換えで禁じた行為を書き込むもの、判定できないものは当てない。
  // 校閲と同じく、禁じた行為ではない言及(棚の唐辛子など)を消す置き換えも当てない
  const scenes = splitScenes(body);
  const after = splitScenes(result.body);
  const bad = new Set<number>();
  for (let si = 0; si < after.length; si++) {
    if (after[si] === scenes[si]) continue;
    if (!(await rewriteKeepsForbidden(ctx, 0, scenes[si] ?? "", after[si], true))) bad.add(si);
  }
  if (!bad.size) return { body: result.body, edits: result.applied, skipped: result.skipped };
  const keep = result.applied.filter((e) => !bad.has(e.scene));
  const again = applyEdits(body, keep, lines, c.quote.trim() ? c.offset : undefined);
  const dropped = result.applied.filter((e) => bad.has(e.scene)).map((edit) => ({ edit, reason: "禁止事項に当たる・当たるか判定できない、または禁止事項の行為ではない記述を消してしまいます" }));
  return { body: again.body, edits: again.applied, skipped: [...result.skipped, ...again.skipped, ...dropped] };
}

/** 修正を採用した後に、要約を書き直した本文で作り直す(共通の設定の経緯は、実行する側で作り直す) */
async function stepRefresh(ctx: Ctx) {
  const ch = ctx.get().chapters[0];
  if (!ch?.body.trim()) return;
  ctx.stage("要約を作り直し中");
  await stepDigest(ctx, 0);
  ctx.log("要約を作り直しました");
}

/**
 * 前の話の修正(source)と、この話の本文・あらすじ・構成・設定資料の追記が食い違っていないかを確認する。
 * 結果は話の impact に残し、当てるかどうかは利用者が決める(自動では当てない)。
 */
async function stepImpact(ctx: Ctx, source: ImpactReport["source"]) {
  const story = ctx.get();
  const scenes = splitScenes(story.chapters[0]?.body ?? "");
  const lines = story.lines ?? [];
  const items: ImpactReport["items"] = [];
  const reasons: string[] = [];
  // 確認できなかった場面(0始まり)。失敗を「食い違いなし」と取り違えないよう、結果に残す
  const failedScenes: number[] = [];
  // 置き換えでは直せない(修正案がない)食い違いの数
  let unfixable = 0;
  let rewrite = false;
  for (let si = 0; si < scenes.length; si++) {
    throwIfAborted(ctx);
    ctx.stage(`前の話の修正との食い違いを確認中(場面 ${si + 1}/${scenes.length})`);
    let r: { issues?: { quote: string; problem: string; replacement: string }[]; rewrite?: boolean; reason?: string } = {};
    try {
      r = await chatJson<typeof r>(ctx.settings, {
        messages: impactPrompt(ctx.get(), si, source),
        schema: impactSchema,
        signal: ctx.signal,
        numPredict: 3000,
        temperature: 0.1,
      });
    } catch (e) {
      if (ctx.signal.aborted) throw e;
      failedScenes.push(si);
      ctx.log(`場面${si + 1}を確認できませんでした`);
      continue;
    }
    const raw = (r.issues ?? []).filter((x) => x.quote?.trim() && x.problem?.trim());
    // 修正案が禁止事項に当たらないかは、校閲と同じ判定を使う
    const verdict = await judgeConsistency(ctx, 0, si, raw);
    const scene = scenes[si];
    raw.forEach((x, k) => {
      const quote = x.quote.trim();
      const replacement = cleanProse(x.replacement ?? "");
      const d = verdict.decide(k);
      const at = locateEdit(scene, quote);
      const next = at >= 0 && replacement ? scene.slice(0, at) + replacement + scene.slice(at + quote.length) : scene;
      const note =
        d.kind === "breaks"
          ? `修正案が禁止事項「${d.item}」に当たるため、修正案を取り消しました`
          : d.kind === "unsure"
            ? "修正案が禁止事項に当たるか判定できなかったため、当てません"
            : d.kind === "mention"
              ? "禁止事項の行為ではない記述を消す修正案なので、当てません"
            : at < 0
              ? "該当箇所が本文の中で1箇所に決まりません"
              : !replacement
                ? "置き換えでは直せません"
                : strayLatin(scene, replacement)
                  ? "修正案に、本文にない英字が混じっているため当てません"
                  : !keepsLines(scene, next, lines)
                    ? "指定のセリフが消えてしまうため、当てません"
                    : undefined;
      if (!replacement) unfixable++;
      items.push({ quote, problem: x.problem.trim(), replacement: d.kind === "breaks" ? "" : replacement, scene: si, auto: !note, ...(note ? { note } : {}) });
    });
    if (r.rewrite) rewrite = true;
    if (raw.length || r.rewrite) reasons.push(`場面${si + 1}:${(r.reason ?? "").trim() || `${raw.length}件の食い違い`}`);
  }

  ctx.stage("あらすじ・構成・設定資料を確認中");
  let outline: ImpactReport["outline"];
  let outlineFailed = false;
  try {
    const o = await chatJson<{ conflict?: boolean; reason?: string; synopsis?: string; plan?: string; beats?: string[]; notes?: { name: string; notes: string }[] }>(ctx.settings, {
      messages: impactOutlinePrompt(ctx.get(), source),
      schema: impactOutlineSchema,
      signal: ctx.signal,
      numPredict: 4096,
      temperature: 0.1,
    });
    const changes = o.conflict ? outlineChanges(ctx.get(), o) : {};
    if (Object.keys(changes).length) outline = { ...changes, reason: (o.reason ?? "").trim() };
  } catch (e) {
    if (ctx.signal.aborted) throw e;
    outlineFailed = true;
    ctx.log("あらすじ・構成・設定資料を確認できませんでした");
  }
  // 置き換えでは直せない食い違いが多いときも、書き直しをすすめる(当てない理由が禁止事項や位置のものは数えない)
  const failed = failedScenes.length || outlineFailed ? { scenes: failedScenes, outline: outlineFailed } : undefined;
  const report: ImpactReport = {
    source,
    checkedAt: new Date().toISOString(),
    items,
    rewrite: rewrite || unfixable >= 3,
    reason: reasons.join(" / "),
    ...(outline ? { outline } : {}),
    ...(failed ? { failed } : {}),
  };
  ctx.update((s) => void (s.impact = report));
  const found = items.length || outline;
  const missing = failed
    ? `確認できなかったところがあります(${[...failedScenes.map((si) => `場面${si + 1}`), ...(outlineFailed ? ["あらすじ・構成・設定資料"] : [])].join("、")})。もう一度確認してください`
    : "";
  ctx.log(
    found
      ? `前の話の修正と食い違う箇所:本文 ${items.length}件${outline ? "、あらすじ・構成の更新案あり" : ""}${report.rewrite ? "(書き直しをすすめます)" : ""}${missing ? `。${missing}` : ""}`
      : missing || "前の話の修正と食い違う箇所は見つかりませんでした",
  );
}

// ---------------------------------------------------------------- 実行

/** 書き直した場面と、その1つ前を入れ替える(もう一度呼ぶと元に戻る) */
export function swapScene(s: Story, ci: number, si: number) {
  const ch = s.chapters[ci];
  const prev = ch?.previousScenes?.[si];
  if (!prev?.text) return;
  const was = hasUnchecked(s);
  const now = { text: splitScenes(ch.body)[si] ?? "", digest: ch.digest, issues: structuredClone(ch.issues.filter((x) => x.scene === si)) };
  const done = sceneProofreadOf(ch);
  done[si] = false;
  ch.sceneProofread = done;
  ch.proofread = false;
  ch.body = replaceScene(ch.body, si, prev.text);
  ch.digest = prev.digest;
  ch.issues = [...ch.issues.filter((x) => x.scene !== si), ...structuredClone(prev.issues)];
  ch.previousScenes![si] = now;
  // 決まり事を点検できなかった記録が戻れば、完成のままにしない
  settleStatus(s, was);
}

function resetChapter(ch: Chapter) {
  delete ch.previousScenes;
  ch.body = "";
  ch.sceneDone = 0;
  ch.digest = "";
  ch.proofread = false;
  delete ch.sceneProofread;
  ch.issues = [];
}

export async function runTask(ctx: Ctx, task: Task): Promise<void> {
  switch (task.kind) {
    case "bible":
      await stepBible(ctx);
      return;
    case "brackets": {
      const fixed = await checkBrackets(ctx, task.index, task.scene);
      // 点検を繰り返しても、同じ指摘を増やさない(「無視する」にした指摘もそのまま残す)
      ctx.update((s) => {
        const issues = s.chapters[task.index].issues;
        issues.push(...fixed.filter((x) => !issues.some((y) => y.quote === x.quote && y.replacement === x.replacement && y.scene === x.scene)));
      });
      return;
    }
    case "numbers": {
      const indices = task.index === "all" ? ctx.get().chapters.map((_, i) => i) : [task.index];
      let total = 0;
      for (const i of indices) total += unifyNumbers(ctx, i, task.scene);
      if (!total) ctx.log("数字の表記は統一されていました");
      return;
    }
    case "subtitles":
      await stepSubtitles(ctx);
      return;
    case "outline":
      await stepOutline(ctx);
      return;
    case "chapter":
      ctx.update((s) => {
        keepChapter(s.chapters[task.index]);
        resetChapter(s.chapters[task.index]);
        // 連載の話(1章だけ)では、章の書き直しは本文を丸ごと作り直すことなので、古い本文への指摘も片付ける
        if (s.chapters.length === 1) clearCorrections(s);
      });
      await stepChapter(ctx, task.index);
      return;
    case "scene": {
      const ci = task.index;
      ctx.stage(`${scopeLabel(ctx.get(), ci, task.scene)} を書き直し中`);
      ctx.update((s) => assignLines(s));
      await writeScene(ctx, ci, task.scene);
      ctx.log(`${scopeLabel(ctx.get(), ci, task.scene)} を書き直しました`);
      // 章の要約は後の執筆や経緯の更新で使うので、書き直した内容で作り直す
      const ch = ctx.get().chapters[ci];
      if (ch.digest && ch.sceneDone >= ch.beats.length) {
        ctx.stage("要約を作り直し中");
        await stepDigest(ctx, ci);
      }
      return;
    }
    case "proofread": {
      // 決まり事のある話は、残りを手で校閲し終えたら完成にする
      const was = hasUnchecked(ctx.get()) || rulesOf(ctx.get()).length > 0;
      if (task.index !== "all" && task.scene !== undefined) {
        await stepProofread(ctx, task.index, task.scene);
        ctx.update((s) => settleStatus(s, was));
        return;
      }
      const indices =
        task.index === "all"
          ? ctx.get().chapters.map((_, i) => i).filter((i) => ctx.get().chapters[i].body)
          : [task.index];
      for (const i of indices) await proofreadChapter(ctx, i, false);
      ctx.update((s) => settleStatus(s, was));
      return;
    }
    case "fixSuggest":
      await stepFixSuggest(ctx, task.id);
      return;
    case "fixDraft":
      await stepFixDraft(ctx, task.id);
      return;
    case "refresh":
      await stepRefresh(ctx);
      return;
    case "impact":
      await stepImpact(ctx, task.source);
      return;
    case "all": {
      ctx.update((s) => {
        s.status = "producing";
      });
      if (!ctx.get().bible.generated) await stepBible(ctx);
      if (!ctx.get().chapters.length) await stepOutline(ctx);
      for (let i = 0; i < ctx.get().chapters.length; i++) await stepChapter(ctx, i);
      for (let i = 0; i < ctx.get().chapters.length; i++) {
        await recheckRules(ctx, i);
        if (!ctx.get().chapters[i].proofread) await proofreadChapter(ctx, i, true);
      }
      // 場面数が構成より少ない話も、書き足す処理はないので、ここでは完成にする(isWhole で止めると、何度生成しても終わらない)
      if (hasUnchecked(ctx.get())) {
        // 完成にしない(完成にすると、まとめて生成するときに、点検のやり直しの対象から外れる)
        ctx.log("決まり事を点検できなかった所があるため、まだ完成にしていません。もう一度生成を始めると、決まり事の点検だけをやり直します。点検せずに進める場合は、その指摘の「無視する」か「対応済みにする」を選んでください");
        return;
      }
      ctx.update((s) => {
        s.status = "done";
      });
      ctx.stage("完了");
      ctx.log("物語が完成しました");
      return;
    }
  }
}
