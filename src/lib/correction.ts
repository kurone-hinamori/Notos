// 連載の話の本文への指摘と、その修正(採用・元に戻す・以降の話への影響の反映)。
// モデルを呼ぶ処理は pipeline.ts にあり、ここでは話の内容の書き換えだけを行う。
import type { Anthology, Bible, Correction, EpisodeSnapshot, FixDraft, FixEdit, FixMode, ImpactReport, NoteFix, Story } from "../types";
import { hasLine, newId, sameName, splitScenes, withoutBlankLines } from "./text";
import { hasUnchecked, settleStatus } from "./issues";

// ---------------------------------------------------------------- 共通の設定の経緯

/** 経緯を持つ共通の設定(登場人物・場所・品物・用語) */
function historyTargets(a: Anthology): { id: string; name: string; history: { episodeId: string; text: string }[] }[] {
  return [...(a.cast ?? []), ...(["places", "items", "terms"] as const).flatMap((k) => a.shared?.[k] ?? [])];
}

/** その話が残した経緯 */
export function historyOf(a: Anthology, episodeId: string): { id: string; name: string; text: string }[] {
  return historyTargets(a).flatMap((t) => t.history.filter((h) => h.episodeId === episodeId).map((h) => ({ id: t.id, name: t.name, text: h.text })));
}

/**
 * その話が残した経緯を、控えの内容に戻す(控えにない設定からは、その話の経緯を消す)。
 * 控えと設定は id で対応させる(同じ名前の設定が複数あっても、両方に付けない)。
 * id のない以前の控えは名前で対応させ、同じ名前の設定が複数あれば最初のものにだけ付ける。
 */
export function restoreHistory(a: Anthology, episodeId: string, saved: { id?: string; name: string; text: string }[]) {
  const targets = historyTargets(a);
  const owner = (x: { id?: string; name: string }) => (x.id ? targets.find((t) => t.id === x.id) : targets.find((t) => t.name === x.name));
  for (const t of targets) {
    const kept = t.history.filter((h) => h.episodeId !== episodeId);
    t.history.length = 0;
    t.history.push(...kept, ...saved.filter((x) => owner(x) === t).map((x) => ({ episodeId, text: x.text })));
  }
}

/**
 * 連載の話に修正を当てる(change)。新しく採用した修正の控えに、当てる前のその話の経緯も残す。
 * 採用の後に経緯は書き直した本文から作り直されるので、戻すときにこの控えで元に戻す。
 */
export function adoptInSeries(a: Anthology, index: number, change: (e: Story) => void) {
  const e = a.episodes[index];
  const history = historyOf(a, e.id);
  const was = new Set((e.corrections ?? []).filter((c) => c.state === "applied").map((c) => c.id));
  change(e);
  for (const c of e.corrections ?? []) {
    if (c.state === "applied" && !was.has(c.id) && c.before && !c.before.history) c.before.history = structuredClone(history);
  }
}

/**
 * 連載の話で、採用した修正の前に戻す(本文・あらすじ・設定資料と、その話の経緯)。
 * 経緯の控えがない(以前のデータ)ときは false を返すので、呼ぶ側で戻した本文から経緯を作り直す。
 */
export function revertInSeries(a: Anthology, index: number, id: string): { reverted: boolean; historyRestored: boolean } {
  const e = a.episodes[index];
  const saved = findCorrection(e, id)?.before?.history;
  if (!revertCorrection(e, id)) return { reverted: false, historyRestored: false };
  if (!saved) return { reverted: true, historyRestored: false };
  restoreHistory(a, e.id, saved);
  return { reverted: true, historyRestored: true };
}

/** 本文の目印(修正案を作った後に本文が変わったかを知るため。中身の比較の代わり) */
export function bodyKey(body: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < body.length; i++) h = Math.imul(h ^ body.charCodeAt(i), 0x01000193);
  return `${body.length}:${(h >>> 0).toString(36)}`;
}

/** 修正案を作った後に、本文が(手で直すなどして)変わったか */
export const draftIsStale = (s: Story, d: FixDraft) => !!d.baseKey && d.baseKey !== bodyKey(s.chapters[0]?.body ?? "");

/** 指摘の直し方(利用者が選んでいなければ、モデルの提案。提案もなければ範囲の有無から決める) */
export function modeOf(c: Correction): FixMode {
  return c.mode ?? c.suggested?.mode ?? (c.quote.trim() ? "partial" : "episode");
}

/** 場面の書き直しで書き直す場面(0始まり) */
export function sceneOf(c: Correction): number {
  return c.scene ?? c.suggested?.scene ?? 0;
}

/** 話に新しい指摘を足す */
export function addCorrection(s: Story, fields: Pick<Correction, "note" | "quote"> & Partial<Correction>): Correction {
  const c: Correction = { id: newId(), createdAt: new Date().toISOString(), state: "open", ...fields };
  (s.corrections ??= []).push(c);
  return c;
}

export function findCorrection(s: Story, id: string): Correction | undefined {
  return s.corrections?.find((c) => c.id === id);
}

/** 修正を採用する前の内容 */
export function snapshotOf(s: Story): EpisodeSnapshot {
  const ch = structuredClone(s.chapters[0]);
  delete ch.previous;
  delete ch.previousScenes;
  delete ch.revision;
  return { synopsis: s.synopsis, chapter: ch, bible: structuredClone(s.bible) };
}

/** 設定資料の項目の追記を書き換える(名前が見つからないものは無視する) */
export function applyNotes(b: Bible, notes: NoteFix[] | undefined): number {
  let n = 0;
  for (const fix of notes ?? []) {
    const hit = [...b.characters, ...b.places, ...b.items, ...b.terms].find((x) => sameName(x.name, fix.name));
    if (!hit || hit.notes === fix.notes) continue;
    hit.notes = fix.notes;
    n++;
  }
  return n;
}

/** 本文のある場面の中で、置き換える箇所の位置。見つからない・何度も出てきて決められないときは -1 */
export function locateEdit(scene: string, quote: string, offset?: number): number {
  if (!quote) return -1;
  if (offset !== undefined && scene.slice(offset, offset + quote.length) === quote) return offset;
  const at = scene.indexOf(quote);
  if (at < 0 || scene.indexOf(quote, at + 1) >= 0) return -1;
  return at;
}

/** 場面の中の1箇所を置き換える。修正案の中にも、前後の改行とのつなぎ目にも空行を入れない(空行は場面の区切りなので) */
export function replaceIn(scene: string, at: number, quote: string, replacement: string): string {
  return withoutBlankLines(scene.slice(0, at) + replacement + scene.slice(at + quote.length));
}

/**
 * 修正案に、元の本文にない英字の並びが混じっているか。
 * モデルが置き換えの文の終わりに意味のない英字(「…音だけだ clogg」など)を付けることがあったため、当てずに知らせる。
 */
export function strayLatin(original: string, replacement: string): boolean {
  return (replacement.match(/[A-Za-zＡ-Ｚａ-ｚ]{2,}/g) ?? []).some((w) => !original.includes(w));
}

/** 置き換えで、指定のセリフが消えないか */
export function keepsLines(before: string, after: string, lines: string[]): boolean {
  return lines.every((l) => !hasLine(before, l) || hasLine(after, l));
}

/** 本文の中で、引用のある場面(0始まり)。見つからなければ -1 */
export function sceneOfQuote(body: string, quote: string): number {
  return quote ? splitScenes(body).findIndex((s) => s.includes(quote)) : -1;
}

/**
 * 置き換えをまとめて当てる。当てられなかったものは理由と一緒に返す。
 * offset は選んだ範囲の位置(1件目だけに使う)。
 */
export function applyEdits(body: string, edits: FixEdit[], lines: string[], offset?: number): { body: string; applied: FixEdit[]; skipped: { edit: FixEdit; reason: string }[] } {
  const scenes = splitScenes(body);
  const applied: FixEdit[] = [];
  const skipped: { edit: FixEdit; reason: string }[] = [];
  edits.forEach((e, k) => {
    const scene = scenes[e.scene];
    const at = scene === undefined ? -1 : locateEdit(scene, e.quote, k === 0 ? offset : undefined);
    if (!e.replacement.trim() || e.replacement === e.quote) return void skipped.push({ edit: e, reason: "修正案がありません" });
    if (at < 0) return void skipped.push({ edit: e, reason: "該当箇所が本文の中で1箇所に決まりません" });
    if (strayLatin(scene, e.replacement)) return void skipped.push({ edit: e, reason: "修正案に、本文にない英字が混じっています" });
    const next = replaceIn(scene, at, e.quote, e.replacement);
    if (!keepsLines(scene, next, lines)) return void skipped.push({ edit: e, reason: "指定のセリフが消えてしまいます" });
    scenes[e.scene] = next;
    applied.push(e);
  });
  return { body: scenes.join("\n\n"), applied, skipped };
}

/** 修正案を話に当てる(当てる前の内容を指摘に残す) */
export function adoptDraft(s: Story, id: string): boolean {
  const c = findCorrection(s, id);
  const d = c?.draft;
  const ch = s.chapters[0];
  if (!c || !d || !ch || c.state !== "open") return false;
  const was = hasUnchecked(s);
  c.before = snapshotOf(s);
  applyDraft(s, d);
  c.state = "applied";
  c.appliedAt = new Date().toISOString();
  c.change = d.change;
  c.mode = d.mode;
  delete c.draft;
  settleStatus(s, was);
  return true;
}

/** 修正案の中身を話に当てる */
function applyDraft(s: Story, d: FixDraft) {
  const ch = s.chapters[0];
  const before = splitScenes(ch.body);
  ch.body = d.body;
  const after = splitScenes(ch.body);
  if (d.synopsis !== undefined) s.synopsis = d.synopsis;
  if (d.plan !== undefined) ch.plan = d.plan;
  if (d.beats) ch.beats = [...d.beats];
  if (d.sceneTitles) ch.sceneTitles = [...d.sceneTitles];
  applyNotes(s.bible, d.notes);
  ch.sceneDone = Math.max(ch.sceneDone, after.length);
  const done = Array.from({ length: Math.max(ch.beats.length, after.length) }, (_, i) => ch.sceneProofread?.[i] ?? ch.proofread);
  if (d.mode === "episode") {
    ch.issues = structuredClone(d.issues ?? []);
    ch.sceneProofread = d.sceneProofread ? [...d.sceneProofread] : done.map(() => false);
  } else if (d.mode === "scene" && d.scene !== undefined) {
    ch.issues = [...ch.issues.filter((x) => x.scene !== d.scene), ...structuredClone(d.issues ?? [])];
    done[d.scene] = d.sceneProofread?.[d.scene] ?? false;
    ch.sceneProofread = done;
  } else {
    // 部分修正:書き換えた場面は、校閲し直せるように未校閲にする
    after.forEach((t, i) => {
      if (t !== before[i]) done[i] = false;
    });
    ch.sceneProofread = done;
  }
  ch.proofread = (ch.sceneProofread ?? []).length > 0 && ch.sceneProofread!.every(Boolean);
}

/**
 * 採用した修正の前の内容に戻す。この修正より後に採用した修正(同じ話)も、あわせて取り消し扱いにする。
 * 戻したことは指摘の状態(reverted)として残す。
 */
export function revertCorrection(s: Story, id: string): boolean {
  const c = findCorrection(s, id);
  if (!c || c.state !== "applied" || !c.before || !s.chapters[0]) return false;
  const was = hasUnchecked(s);
  const b = structuredClone(c.before);
  s.synopsis = b.synopsis;
  s.bible = b.bible;
  // 1つ前の本文などの控えは残す
  const { previous, previousScenes } = s.chapters[0];
  s.chapters[0] = { ...b.chapter, ...(previous ? { previous } : {}), ...(previousScenes ? { previousScenes } : {}) };
  for (const x of s.corrections ?? []) {
    if (x.state === "applied" && (x === c || (x.appliedAt ?? "") > (c.appliedAt ?? ""))) x.state = "reverted";
  }
  settleStatus(s, was);
  return true;
}

/** 元に戻せる、採用した修正のうち最新のもの */
export function latestApplied(s: Story): Correction | undefined {
  return [...(s.corrections ?? [])].filter((c) => c.state === "applied").sort((a, b) => (a.appliedAt ?? "").localeCompare(b.appliedAt ?? "")).pop();
}

/** 以降の話の確認に渡す、修正の内容 */
export function impactSourceOf(s: Story, c: Correction): ImpactReport["source"] {
  return { episodeId: s.id, correctionId: c.id, title: s.title, change: (c.change ?? c.draft?.change ?? c.note).trim() };
}

/**
 * 影響の確認の結果のうち、当てられる部分修正を、その話の修正として当てる(元に戻せる)。
 * 当てた修正の id を返す。当てるものがなければ undefined。
 */
export function applyImpactPartial(s: Story, lines: string[]): string | undefined {
  const r = s.impact;
  const ch = s.chapters[0];
  if (!r || !ch) return undefined;
  const edits = r.items.filter((x) => x.auto).map(({ quote, replacement, scene, problem }) => ({ quote, replacement, scene, problem }));
  if (!edits.length) return undefined;
  const result = applyEdits(ch.body, edits, lines);
  if (!result.applied.length) return undefined;
  const c = addCorrection(s, {
    note: `「${r.source.title}」の修正(${r.source.change})にあわせて、食い違う箇所を直す`,
    quote: "",
    mode: "partial",
    origin: { episodeId: r.source.episodeId, correctionId: r.source.correctionId },
  });
  c.draft = { mode: "partial", body: result.body, edits: result.applied, skipped: result.skipped, change: r.source.change, createdAt: new Date().toISOString() };
  adoptDraft(s, c.id);
  r.decision = "partial";
  return c.id;
}

/** 影響の確認で、確認できなかったところ(場面は unit で呼ぶ)。すべて確認できたら空文字 */
export function impactFailures(r: ImpactReport, unit: (si: number) => string): string {
  if (!r.failed) return "";
  return [...r.failed.scenes.map(unit), ...(r.failed.outline ? ["あらすじ・構成・設定資料"] : [])].join("、");
}

/**
 * 部分修正を当てる前に、確かめてもらう文。確認できなかったところがあれば、その場面を挙げる(なければ空文字)。
 * 見落とした場面を残したまま先へ進まないよう、当てる前に一度止める。
 */
export function partialWarning(r: ImpactReport, unit: (si: number) => string): string {
  const missing = impactFailures(r, unit);
  if (!missing) return "";
  return `確認できなかったところがあります(${missing})。そこにも食い違いが残っているかもしれません。
先に「この話を確認し直す」で確かめることをおすすめします。それでも、確認できた分の部分修正を当てますか?`;
}

/** 影響の確認で、すべてを確認でき、食い違いも見つからなかったか */
export const impactClean = (r: ImpactReport) => !r.items.length && !r.outline && !impactFailures(r, String);

/** 影響の確認の結果から、その話を書き直すための指摘を作る。作った指摘の id を返す */
export function impactRewriteCorrection(s: Story): string | undefined {
  const r = s.impact;
  if (!r) return undefined;
  const found = r.items.map((x) => `- 場面${x.scene + 1}「${x.quote.slice(0, 60)}」:${x.problem}`).join("\n");
  const c = addCorrection(s, {
    note: `前の話「${r.source.title}」を直したので、この話もそれに合わせて書き直す。正しい事実:${r.source.change}${found ? `\n食い違っている箇所:\n${found}` : ""}`,
    quote: "",
    mode: "episode",
    origin: { episodeId: r.source.episodeId, correctionId: r.source.correctionId },
  });
  r.decision = "rewrite";
  return c.id;
}

/** 影響の確認で出た、あらすじ・構成・設定資料の更新案を当てる(元に戻せるよう、修正として記録する) */
export function applyImpactOutline(s: Story): boolean {
  const r = s.impact;
  const o = r?.outline;
  if (!r || !o || r.outlineApplied) return false;
  const c = addCorrection(s, {
    note: `「${r.source.title}」の修正にあわせて、あらすじ・構成・設定資料を更新する`,
    quote: "",
    mode: "partial",
    origin: { episodeId: r.source.episodeId, correctionId: r.source.correctionId },
  });
  c.before = snapshotOf(s);
  if (o.synopsis !== undefined) s.synopsis = o.synopsis;
  const ch = s.chapters[0];
  if (ch && o.plan !== undefined) ch.plan = o.plan;
  if (ch && o.beats && o.beats.length === ch.beats.length) ch.beats = [...o.beats];
  applyNotes(s.bible, o.notes);
  c.state = "applied";
  c.appliedAt = new Date().toISOString();
  c.change = r.source.change;
  r.outlineApplied = true;
  return true;
}

/**
 * 話の本文を丸ごと作り直すときは、その話の指摘・修正案・影響の確認の結果を片付ける。
 * 指摘の範囲や修正案は古い本文に対するもので、「この修正の前に戻す」の控えを今の本文に当てると、作り直した本文が消えてしまうため。
 * (作り直す前の内容は、keepStory で「1つ前」と一緒に残すので、「1つ前と入れ替える」で戻せる)
 */
export function clearCorrections(s: Story) {
  delete s.corrections;
  delete s.impact;
}

/**
 * 影響の確認の結果が、もう当てはまらないか。
 * 元になった修正の話がない・作り直して修正がなくなった・その修正を元に戻した、のいずれか。
 */
export const impactIsStale = (a: Anthology, r: ImpactReport) => !sourceLive(a, r.source);

/** 前の話の修正が、まだ採用されたままか */
function sourceLive(a: Anthology, o: { episodeId: string; correctionId: string }): boolean {
  const from = a.episodes.find((e) => e.id === o.episodeId);
  return !!from && findCorrection(from, o.correctionId)?.state === "applied";
}

/**
 * 連載のほかの話に残っている、もう当てはまらない影響の確認の結果を片付ける。
 * その確認から始めて、まだ採用していない指摘(書き直しの依頼など)も取り消す。
 * 採用済みの修正は、その話の本文に当たっているので残す(その話の「この修正の前に戻す」で戻せる)。
 * 片付けた話の数を返す。
 */
export function settleImpacts(a: Anthology): number {
  let n = 0;
  for (const e of a.episodes) {
    if (e.impact && !sourceLive(a, e.impact.source)) {
      delete e.impact;
      n++;
    }
    for (const c of e.corrections ?? []) {
      if (c.state === "open" && c.origin && !sourceLive(a, c.origin)) {
        c.state = "cancelled";
        delete c.draft;
      }
    }
  }
  return n;
}

/**
 * 修正案の構成などのうち、元と違うものだけを残す(違わないものは未設定にする)。
 * beats は要素数が違えば使わない(場面の数=連載の回数は変えない)。
 */
export function outlineChanges(
  s: Story,
  raw: { synopsis?: string; plan?: string; beats?: string[]; notes?: NoteFix[] },
): Pick<FixDraft, "synopsis" | "plan" | "beats" | "notes"> {
  const ch = s.chapters[0];
  const out: Pick<FixDraft, "synopsis" | "plan" | "beats" | "notes"> = {};
  const synopsis = raw.synopsis?.trim();
  if (synopsis && synopsis !== s.synopsis.trim()) out.synopsis = synopsis;
  const plan = raw.plan?.trim();
  if (ch && plan && plan !== ch.plan.trim()) out.plan = plan;
  const beats = (raw.beats ?? []).map((b) => b?.trim() ?? "");
  if (ch && beats.length === ch.beats.length) {
    const merged = beats.map((b, i) => b || ch.beats[i]);
    if (merged.some((b, i) => b !== ch.beats[i].trim())) out.beats = merged;
  }
  const all = [...s.bible.characters, ...s.bible.places, ...s.bible.items, ...s.bible.terms];
  const notes = (raw.notes ?? []).filter((n) => {
    const hit = n?.name?.trim() && all.find((x) => sameName(x.name, n.name));
    return !!hit && typeof n.notes === "string" && n.notes.trim() !== hit.notes.trim();
  });
  if (notes.length) out.notes = notes.map((n) => ({ name: all.find((x) => sameName(x.name, n.name))!.name, notes: n.notes.trim() }));
  return out;
}
