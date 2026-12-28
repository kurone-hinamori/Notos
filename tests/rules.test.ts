// 物語全体での決まり事のテスト(npm test)
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { Anthology, Correction, Settings, Story } from "../src/types.ts";
import { DEFAULT_SETTINGS } from "../src/types.ts";
import { parseRules, quotesInLines, readRuleFindings, rulesBlock, rulesForFix, sameBrackets } from "../src/lib/rules.ts";
import { conceptRequestFor, duplicateAnthology, hasOpenIssues, resetEpisode, sharedContextFor } from "../src/lib/anthology.ts";
import { applyIssue, countInScope, appliedText, hasFix, isWhole, onlyUnchecked, revertIssue, sceneOfIssue, setIssueState } from "../src/lib/issues.ts";
import { splitScenes, withoutBlankLines } from "../src/lib/text.ts";
import { applyEdits } from "../src/lib/correction.ts";
import { swapChapter } from "../src/lib/previous.ts";
import { createAnthology } from "../src/lib/storage.ts";
import { generateCast, generateEntries, historyKeyOf, pullConcept, runTask, swapScene, type Ctx, type Task } from "../src/lib/pipeline.ts";
import {
  bibleUpdatePrompt, castChangesPrompt, digestPrompt, fixEditsPrompt, fixPassagePrompt, fixPlanPrompt, fixSuggestPrompt,
  impactOutlinePrompt, impactPrompt, insertLinePrompt, revisionRules,
} from "../src/lib/prompts.ts";

const RULE = "村人Aや村人Bではなく、モブにも名前を付けること。";

let calls: { system: string; user: string }[] = [];
let replies: Record<string, unknown> = {};
globalThis.fetch = (async (_url: string, init?: { body?: string }) => {
  const { messages } = JSON.parse(init?.body ?? "{}") as { messages: { content: string }[] };
  const [system, user] = messages.map((m) => m.content);
  calls.push({ system, user });
  const key = Object.keys(replies).find((k) => system.includes(k));
  const out = key ? replies[key] : { issues: [], edits: [], lines: [] };
  return new Response(`${JSON.stringify({ message: { content: typeof out === "string" ? out : JSON.stringify(out) } })}\n`, { status: 200 });
}) as typeof fetch;
beforeEach(() => {
  calls = [];
  replies = {};
});
const settings: Settings = { ...DEFAULT_SETTINGS, model: "test" };
const promptOf = (when: string) => calls.find((c) => c.system.includes(when));

const series = (rules?: string): Anthology =>
  createAnthology({ title: "連載", keywords: ["村"], note: "", author: "", episodes: 2, scenes: 2, charsPerScene: 20, mode: "series", world: "", cast: [], shared: {}, genre: "", format: "kakuyomu", rules });

const BODY = "村人Aが井戸で水を汲んだ。\n「おはよう」と村人Bが言った。\n\nレオンは村を出た。";
/** 本文のある第1話(生成の直前と同じように、共通の情報を渡しておく) */
function episode(rules?: string, body = BODY): Story {
  const a = series(rules);
  const e = a.episodes[0];
  Object.assign(e, { title: "旅立ち", synopsis: "レオンが村を出る", shared: sharedContextFor(a, 0) });
  e.bible.generated = true;
  e.chapters = [{ title: "旅立ち", plan: "", beats: ["井戸", "出発"], body, sceneDone: 2, digest: "要約", proofread: false, issues: [] }];
  return e;
}
async function run(story: Story, task: Task): Promise<Story & { logs: string[] }> {
  let s = story;
  const logs: string[] = [];
  const ctx: Ctx = {
    settings, signal: new AbortController().signal, get: () => s,
    update: (m) => { const n = structuredClone(s); m(n); s = n; },
    stage: () => undefined, stream: () => undefined, log: (m) => void logs.push(m),
  };
  await runTask(ctx, task);
  return { ...s, logs };
}

test("1行を1つの決まり事として読み、読点では区切らない", () => {
  assert.deepEqual(parseRules(`${RULE}\n\n・魔法の名はカタカナ\n2. 数は、漢字で書く\n1.5倍という言葉を使わない\n${RULE}`), [RULE, "魔法の名はカタカナ", "数は、漢字で書く", "1.5倍という言葉を使わない"]);
  assert.deepEqual(parseRules("1）名前を付ける\n２）数は漢字\n(3) 短く書く\n３．５倍と書かない"), ["名前を付ける", "数は漢字", "短く書く", "３．５倍と書かない"]);
  assert.deepEqual(parseRules(undefined), []);
  assert.equal(rulesBlock([], "x") + rulesBlock(undefined, "x") + rulesForFix([]), "");
});

test("決まり事のない以前の作品は、保存する形も渡す情報も変わらない", () => {
  const a = series();
  assert.ok(!("rules" in a));
  assert.ok(!("rules" in sharedContextFor(a, 0)));
  assert.deepEqual(JSON.parse(JSON.stringify(a)), a);
  // rules のない shared や、shared そのものがない話でも読める
  const e = episode();
  delete e.shared;
  assert.ok(!digestPrompt(e, 0)[1].content.includes("決まり事") && !insertLinePrompt(e, "本文", [])[1].content.includes("決まり事"));
});

test("全話に渡り、複製しても引き継ぐ", () => {
  const a = series(RULE);
  assert.deepEqual([0, 1].map((i) => sharedContextFor(a, i).rules), [[RULE], [RULE]]);
  assert.equal(duplicateAnthology(a, false).rules, RULE);
});

test("ガチャ・登場人物の案・設定資料・構成・サブタイトル・本文の執筆に渡す", async () => {
  const a = series(RULE);
  await pullConcept(settings, conceptRequestFor(a, 0, { keywords: ["村"], note: "", title: "", lines: [] }));
  await generateCast(settings, { title: "", keywords: [], note: "", world: "", existing: [], count: 1, rules: [RULE] });
  await generateEntries(settings, { kind: "places", title: "", keywords: [], note: "", world: "", cast: [], existing: [], count: 1, rules: [RULE] });
  assert.equal(calls.length, 3);
  replies = {
    "章構成を設計": { chapters: [{ title: "旅立ち", plan: "", beats: ["井戸", "出発"] }] },
    "サブタイトルを考えます": { titles: ["一", "二"] },
    "一場面ずつ執筆": "井戸で太助が水を汲んでいた。朝の光が石畳を照らし、桶の水が静かに揺れていた。",
  };
  const e = episode(RULE);
  e.chapters = [];
  await run(e, { kind: "bible" });
  const done = await run(e, { kind: "outline" });
  await run(done, { kind: "chapter", index: 0 });
  for (const c of calls) {
    const factual = /要約します|追記事項を抽出/.test(c.system);
    assert.equal(c.user.includes(RULE), !factual, c.system);
  }
  for (const k of ["企画案", "設定資料を作成します", "章構成を設計", "サブタイトルを考えます", "一場面ずつ執筆"]) assert.ok(promptOf(k), k);
});

test("本文を直す処理には渡し、事実をまとめる処理と直し方の提案には渡さない", () => {
  const e = episode(RULE);
  const c: Correction = { id: "c", createdAt: "", quote: "村人Aが井戸で水を汲んだ。", note: "井戸ではなく川", state: "open" };
  const src = { title: "前の話", change: "井戸は涸れた" };
  const has = (m: { content: string }[]) => m.some((x) => x.content.includes(RULE));
  for (const m of [fixPlanPrompt(e, c, "partial"), fixPassagePrompt(e, c, BODY, []), fixEditsPrompt(e, c), impactPrompt(e, 0, src), impactOutlinePrompt(e, src), insertLinePrompt(e, BODY, ["「行くよ」"])]) assert.ok(has(m));
  for (const m of [digestPrompt(e, 0), bibleUpdatePrompt(e, 0), castChangesPrompt(e, ["レオン"]), fixSuggestPrompt(e, c)]) assert.ok(!has(m));
  e.chapters[0].revision = "- 指摘:川にする";
  assert.match(revisionRules(e, 0), /物語全体での決まり事も/);
});

const CHECK = "決まり事に沿っているか";
const finding = (more = {}) => ({ quote: "村人Aが井戸で水を汲んだ。", rule: 1, problem: "名前がない", violates: true, replacement: "太助が井戸で水を汲んだ。", ...more });

test("校閲で、反する箇所を修正案つきの指摘に残し、自動では当てない", async () => {
  replies = { [CHECK]: { issues: [finding(), finding(), finding({ quote: "「おはよう」と村人Bが言った。", violates: false }), finding({ quote: "井戸", rule: 9 })] } };
  const s = await run(episode(RULE), { kind: "proofread", index: 0, scene: 0 });
  assert.equal(s.chapters[0].body, BODY);
  assert.deepEqual(s.chapters[0].issues, [{ quote: "村人Aが井戸で水を汲んだ。", problem: `決まり事「${RULE}」:名前がない`, replacement: "太助が井戸で水を汲んだ。", applied: false, scene: 0 }]);
  // 誤字の校閲と設定との照合には渡さない(そこで改名などをして、確かめる前に当ててしまうため)。点検は最後に行う
  assert.ok(!promptOf("経験豊富な校閲者")!.user.includes(RULE) && !promptOf("矛盾を点検")!.user.includes(RULE));
  assert.ok(calls.at(-1)!.system.includes(CHECK));
});

const proofread = { kind: "proofread", index: 0, scene: 0 } as const;

test("無視した指摘は、何度校閲し直しても無視のまま残り、要確認に戻らない", async () => {
  replies = { [CHECK]: { issues: [finding()] } };
  let s: Story = await run(episode(RULE), proofread);
  assert.equal(hasOpenIssues(s), true);
  s.chapters[0].issues[0].state = "ignored";
  for (let k = 0; k < 3; k++) {
    // 途中の校閲でモデルが挙げなくても、無視した記録は残る
    replies = { [CHECK]: { issues: k === 1 ? [] : [finding()] } };
    s = await run(s, k === 2 ? { kind: "proofread", index: 0 } : proofread);
    assert.deepEqual(s.chapters[0].issues.map((x) => x.state), ["ignored"]);
    assert.equal(hasOpenIssues(s), false);
  }
  // 本文が変わって引用がなくなれば、記録も消える
  s.chapters[0].body = "太助が井戸で水を汲んだ。\n\nレオンは村を出た。";
  replies = { [CHECK]: { issues: [] } };
  assert.equal((await run(s, proofread)).chapters[0].issues.length, 0);
});

test("別の場面で無視した同じ文は、この場面では指摘する", async () => {
  const e = episode(RULE, "村人Aが井戸で水を汲んだ。\n\n村人Aが井戸で水を汲んだ。");
  replies = { [CHECK]: { issues: [finding()] } };
  const s = await run(e, proofread);
  s.chapters[0].issues[0].state = "ignored";
  const t = await run(s, { kind: "proofread", index: 0, scene: 1 });
  assert.deepEqual(t.chapters[0].issues.map((x) => [x.scene, x.state]), [[0, "ignored"], [1, undefined]]);
});

test("無視した括弧の指摘も、何度校閲し直しても残る", async () => {
  const e = episode(undefined, "「我は竜だ」\n\nレオンは村を出た。");
  e.shared!.speechRules = [{ who: "竜", bracket: "『』" }];
  replies = { "話し手を判定": { lines: [{ id: 1, speaker: "竜" }] } };
  let s: Story = await run(e, proofread);
  assert.deepEqual(s.chapters[0].issues.map((x) => [x.quote, x.replacement]), [["「我は竜だ」", "『我は竜だ』"]]);
  s.chapters[0].issues[0].state = "ignored";
  // 章全体で校閲していたころの指摘(場面なし)でも引き継ぐ
  delete s.chapters[0].issues[0].scene;
  for (let k = 0; k < 3; k++) {
    s = await run(s, { kind: "proofread", index: 0 });
    assert.deepEqual(s.chapters[0].issues.map((x) => [x.state, x.scene]), [["ignored", 0]]);
  }
});

test("括弧がいくつも並ぶ引用の指摘は、括弧の点検の指摘とみなさず、校閲し直すと入れ替わる", async () => {
  const e = episode(undefined, "「はい」と「いいえ」\n\nレオンは村を出た。");
  e.chapters[0].issues = [{ quote: "「はい」と「いいえ」", problem: "", replacement: "『はい」と「いいえ』", applied: false, state: "ignored", scene: 0 }];
  assert.equal((await run(e, proofread)).chapters[0].issues.length, 0);
});

test("決まり事を点検できなくても校閲は終え、点検できなかったことを要確認に残す", async () => {
  for (const bad of ["これは JSON ではない", {}]) {
    replies = { [CHECK]: bad };
    const s = await run(episode(RULE), proofread);
    assert.deepEqual(s.chapters[0].sceneProofread, [true, false]);
    assert.deepEqual(s.chapters[0].issues.map((x) => [x.unchecked, x.scene]), [[true, 0]]);
    assert.match(s.chapters[0].issues[0].problem, /決まり事を点検できませんでした.*「無視する」/);
    assert.ok(hasOpenIssues(s) && s.logs.some((l) => l.includes("点検できませんでした")));
    // 次に点検できれば消える
    replies = { [CHECK]: { issues: [] } };
    assert.equal((await run(s, proofread)).chapters[0].issues.length, 0);
  }
});

test("本文にない引用は修正案を取り消し、前の場面の引用は指摘しない", async () => {
  replies = { [CHECK]: { issues: [finding({ quote: "村人Cが井戸で水を汲んだ。" })] } };
  let s: Story = await run(episode(RULE), proofread);
  assert.equal(s.chapters[0].issues[0].replacement, "");
  assert.match(s.chapters[0].issues[0].problem, /引用が本文と一致しない/);
  s.chapters[0].issues[0].state = "ignored";
  for (let k = 0; k < 2; k++) s = await run(s, proofread);
  assert.deepEqual([hasOpenIssues(s), s.chapters[0].issues.length], [false, 1]);
  // 本文が変わったら、無視の記録は引き継がない
  replies = { [CHECK]: { issues: [] } };
  s.chapters[0].body = s.chapters[0].body.replace("おはよう", "こんばんは");
  assert.equal((await run(s, proofread)).chapters[0].issues.length, 0);
  replies = { [CHECK]: { issues: [finding()] } };
  assert.equal((await run(episode(RULE), { kind: "proofread", index: 0, scene: 1 })).chapters[0].issues.length, 0);
  // 後の場面の本文は渡していないので、黙って外さず、引用が一致しない指摘として残す
  replies = { [CHECK]: { issues: [finding({ quote: "レオンは村を出た。" })] } };
  assert.match((await run(episode(RULE), proofread)).chapters[0].issues[0].problem, /引用が本文と一致しない/);
});

test("場面の記録がない無視した指摘は、引用のある場面が引き継ぎ、引用がなくなれば消える", async () => {
  const old = (quote: string) => ({ quote, problem: `決まり事「${RULE}」:名前がない`, replacement: "", applied: false, state: "ignored" as const });
  const e = episode(RULE);
  e.chapters[0].issues = [old("「おはよう」と村人Bが言った。"), old("もうない文。")];
  replies = { [CHECK]: { issues: [finding({ quote: "「おはよう」と村人Bが言った。" })] } };
  let s: Story = e;
  for (let k = 0; k < 2; k++) {
    // 2つめの場面では、前の場面の引用なので出さない
    s = await run(s, { kind: "proofread", index: 0 });
    assert.deepEqual(s.chapters[0].issues.map((x) => [x.quote, x.state, x.scene]), [["「おはよう」と村人Bが言った。", "ignored", 0]]);
  }
  // 場面だけの校閲で、設定との照合の自動修正が引用を消したときも残らない
  const f = episode(RULE);
  f.chapters[0].issues = [old("村人Aが井戸で水を汲んだ。")];
  replies = { [CHECK]: { issues: [] }, "矛盾を点検": { issues: [{ quote: "村人Aが井戸で水を汲んだ。", problem: "川", replacement: "村人Aが川で水を汲んだ。" }] } };
  const t = await run(f, proofread);
  assert.ok(t.chapters[0].body.startsWith("村人Aが川で"));
  assert.deepEqual(t.chapters[0].issues.map((x) => x.state), [undefined]);
});

test("決まり事を点検できなかった話は完成にせず、もう一度生成を始めるとその場面の点検だけをやり直す", async () => {
  const broken = async () => {
    replies = { [CHECK]: "これは JSON ではない" };
    const e = episode(RULE);
    e.chapters[0].sceneProofread = [false, true];
    return run(e, { kind: "all" });
  };
  const s = await broken();
  assert.deepEqual([s.status, s.chapters[0].sceneProofread, hasOpenIssues(s)], ["producing", [true, true], true]);
  assert.equal(onlyUnchecked(s), true);
  // 何度失敗しても記録は1つで、同じ実行の中ではやり直さない
  calls = [];
  const again = await run(s, { kind: "all" });
  assert.deepEqual([again.status, again.chapters[0].issues.length, calls.every((c) => c.system.includes(CHECK))], ["producing", 1, true]);
  calls = [];
  replies = { [CHECK]: { issues: [] } };
  const t = await run(s, { kind: "all" });
  assert.deepEqual([t.status, t.chapters[0].proofread, hasOpenIssues(t)], ["done", true, false]);
  // 誤字の校閲や設定との照合はやり直さず、本文も変えない
  assert.deepEqual([calls.length, calls[0].system.includes(CHECK), t.chapters[0].body], [1, true, BODY]);
  assert.equal(onlyUnchecked(t), false);
  // 手で校閲し直しても完成になる
  const u = await broken();
  replies = { [CHECK]: { issues: [] } };
  assert.equal((await run(u, proofread)).status, "done");
});

test("点検できなかった指摘を無視・対応済みにすると完成になり、要確認に戻すと執筆中に戻る", async () => {
  for (const state of ["ignored", "done"] as const) {
    replies = { [CHECK]: "これは JSON ではない" };
    const s: Story = await run(episode(RULE), { kind: "all" });
    assert.deepEqual([s.status, s.chapters[0].issues.length], ["producing", 2]);
    setIssueState(s, 0, 0, state);
    assert.equal(s.status, "producing"); // もう1つの場面がまだ
    setIssueState(s, 0, 1, state);
    assert.deepEqual([s.status, hasOpenIssues(s)], ["done", false]);
    // 点検せずに進めると決めたので、もう一度生成しても点検しない
    calls = [];
    assert.deepEqual([(await run(s, { kind: "all" })).status, calls.length], ["done", 0]);
    setIssueState(s, 0, 1, undefined);
    assert.deepEqual([s.status, hasOpenIssues(s)], ["producing", true]);
  }
  // 書き終えていない話は、無視しても完成にしない。ほかの指摘の扱いでは状態を変えない
  const e = episode(RULE);
  Object.assign(e, { status: "producing" });
  Object.assign(e.chapters[0], { proofread: true, sceneDone: 1, issues: [{ quote: "", problem: "", replacement: "", applied: false, unchecked: true }, { quote: "", problem: "", replacement: "", applied: false }] });
  setIssueState(e, 0, 0, "ignored");
  assert.equal(e.status, "producing");
  e.chapters[0].sceneDone = 2;
  setIssueState(e, 0, 1, "ignored");
  assert.equal(e.status, "producing");
});

test("校閲し直しの途中で止めても、点検できなかった記録は消えない", async () => {
  replies = { [CHECK]: "これは JSON ではない" };
  let s: Story = await run(episode(RULE), proofread);
  const stop = new AbortController();
  const ctx: Ctx = {
    settings, signal: stop.signal, get: () => s,
    update: (m) => { const n = structuredClone(s); m(n); s = n; },
    stage: (t) => { if (t.includes("決まり事")) stop.abort(); }, stream: () => undefined, log: () => undefined,
  };
  const real = globalThis.fetch;
  globalThis.fetch = (async (u: string, init?: RequestInit) => { if (stop.signal.aborted) throw new Error("中断"); return real(u, init); }) as typeof fetch;
  try {
    await assert.rejects(runTask(ctx, proofread));
  } finally {
    globalThis.fetch = real;
  }
  assert.deepEqual(s.chapters[0].issues.map((x) => x.unchecked), [true]);
});

const mark = (scene?: number) => ({ quote: "", problem: "点検できませんでした", replacement: "", applied: false, unchecked: true as const, ...(scene === undefined ? {} : { scene }) });

test("点検のやり直しだけかは要約もみて、経緯のもとの内容が変われば目印も変わる", () => {
  const e = episode(RULE);
  Object.assign(e.chapters[0], { proofread: true, issues: [mark(0), finding({ applied: false, scene: 0 })] });
  assert.equal(onlyUnchecked(e), true);
  const key = historyKeyOf(e, ["レオン"]);
  assert.equal(historyKeyOf(structuredClone(e), ["レオン"]), key);
  assert.notEqual(historyKeyOf(e, ["レオン", "太助"]), key);
  // 点検に失敗した後に修正案を当てると、校閲済みのままでも目印が変わる
  applyIssue(e.chapters[0], 1);
  assert.equal(onlyUnchecked(e), true);
  assert.notEqual(historyKeyOf(e, ["レオン"]), key);
  e.chapters[0].digest = "";
  assert.equal(onlyUnchecked(e), false);
});

test("もうない場面や、場面の決まっていない点検の記録も、次の生成で片付く", async () => {
  replies = { [CHECK]: { issues: [] } };
  for (const [issue, checks] of [[mark(2), 0], [mark(), 2]] as const) {
    calls = [];
    const e = episode(RULE);
    // 構成は3場面だが、本文は2場面しかない
    Object.assign(e.chapters[0], { beats: ["一", "二", "三"], sceneDone: 3, sceneProofread: [true, true, false], issues: [issue] });
    assert.equal(isWhole(e), false);
    const s = await run(e, { kind: "all" });
    assert.deepEqual([s.status, s.chapters[0].issues.length, calls.length], ["done", 0, checks]);
  }
  // 画面では「場面を特定できない指摘」に出る
  const scenes = splitScenes(BODY);
  assert.deepEqual([mark(2), mark(1), mark(), { ...mark(), quote: "レオンは村を出た。" }].map((x) => sceneOfIssue(x, scenes)), [-1, 1, -1, 1]);
});

test("1つ前と入れ替えて点検できなかった記録が戻れば、完成のままにしない", () => {
  const e = episode(RULE);
  e.status = "done";
  Object.assign(e.chapters[0], { proofread: true, previousScenes: { 0: { text: "前の本文。", digest: "", issues: [mark(0)] } } });
  swapScene(e, 0, 0);
  assert.deepEqual([e.status, e.chapters[0].body], ["producing", "前の本文。\n\nレオンは村を出た。"]);
  const f = episode(RULE);
  f.status = "done";
  f.chapters[0].proofread = true;
  const { body, sceneDone, digest, proofread: p } = f.chapters[0];
  f.chapters[0].previous = { body, sceneDone, digest, proofread: p, issues: [mark()] };
  swapChapter(f, 0);
  assert.equal(f.status, "producing");
  swapChapter(f, 0);
  assert.equal(f.status, "done");
});

test("点検できなかった記録のない話は、控えと入れ替えても手で校閲しても、状態を変えない", async () => {
  const f = episode();
  f.status = "producing";
  const { body, sceneDone, digest } = f.chapters[0];
  f.chapters[0].previous = { body, sceneDone, digest, proofread: true, issues: [] };
  swapChapter(f, 0);
  assert.deepEqual([isWhole(f), f.status], [true, "producing"]);
  assert.equal((await run(f, { kind: "proofread", index: 0 })).status, "producing");
});

test("もうない場面の点検できなかった記録は、全場面を校閲し直すと消える", async () => {
  const e = episode(RULE);
  e.chapters[0].issues = [mark(5)];
  assert.equal((await run(e, { kind: "proofread", index: 0 })).chapters[0].issues.length, 0);
});

test("話を作り直す・複製すると、経緯の目印も消える", () => {
  const a = series(RULE);
  a.episodes[0].historyKey = "x";
  assert.equal(duplicateAnthology(a, true).episodes[0].historyKey, undefined);
  resetEpisode(a.episodes[0], false);
  assert.ok(!("historyKey" in a.episodes[0]));
});

test("空行を除くとき、改行の種類が混じっていても CR を残さず、つなぎ目にも空行を作らない", () => {
  assert.equal(withoutBlankLines("A\r\n\r\nB\n \r\n\nC"), "A\nB\nC");
  const r = applyEdits("一。\n二。\n三。", [{ quote: "二。", replacement: "\n弐。\n", scene: 0 }], []);
  assert.equal(r.body, "一。\n弐。\n三。");
});

test("以前の適用済みの指摘は、本文に入っている文字列を示す", () => {
  const it = { quote: "村人A", problem: "", replacement: "太助 ", applied: true, scene: 0 };
  assert.deepEqual([appliedText("太助 が来た。", it), appliedText("太助が来た。", it)], ["太助", "太助"]);
  const old = { ...it, replacement: "太助。\n\n次郎。" };
  assert.equal(appliedText("太助。\n次郎。", old), "太助。\n次郎。");
});

test("本文に場面のない章は、書き終えたとみなさない", () => {
  const e = episode();
  e.chapters[0].proofread = true;
  assert.equal(isWhole(e), true);
  e.chapters[0].body = " \n";
  assert.equal(isWhole(e), false);
  // 短編集・連載の話は、場面が構成より少なければそろっていない。長編の章は区切りを変えられるのでみない
  e.chapters[0].body = "1場面だけ。";
  assert.equal(isWhole(e), false);
  delete e.form;
  assert.equal(isWhole(e), true);
});

test("指定のセリフ・禁止事項のために守れない箇所は指摘せず、自動生成も止めない", async () => {
  const body = "「村人Aを呼べ」と村人Bが言った。\n\nレオンは村を出た。";
  const e = episode(RULE, body);
  e.lines = ["「村人Aを呼べ」"];
  e.forbidden = "主人公が名乗る";
  const quote = "「村人Aを呼べ」と村人Bが言った。";
  replies = { [CHECK]: { issues: [finding({ quote, replacement: "「太助を呼べ」と村人Bが言った。" })] } };
  assert.equal(hasOpenIssues(await run(e, proofread)), false);
  const user = promptOf(CHECK)!.user;
  assert.ok(user.includes("【作者が指定したセリフ(一字も変えない)】\n- 「村人Aを呼べ」") && user.includes("主人公が名乗る"));
  // 守れないと答えたものも出さない
  replies = { [CHECK]: { issues: [finding({ quote, conflict: true, replacement: "" })] } };
  assert.equal(hasOpenIssues(await run(e, proofread)), false);
  // セリフの外が反していれば指摘する
  replies = { [CHECK]: { issues: [finding({ quote, replacement: "「村人Aを呼べ」と次郎が言った。" })] } };
  assert.equal(hasOpenIssues(await run(e, proofread)), true);
  // 優先するものがない話では、守れないという答えを信じない
  replies = { [CHECK]: { issues: [finding({ conflict: true })] } };
  assert.equal(hasOpenIssues(await run(episode(RULE), proofread)), true);
});

test("指定のセリフの中かどうかは、引用の出てくる所すべてで、セリフとして話されているものだけをみる", () => {
  const at = (body: string, quote: string, core: string, replacement = "") => quotesInLines(body, quote, replacement, [core]);
  assert.deepEqual(at("草原で村人Aが【草】と書いた。", "草", "草"), [false, true]);
  // 前の行に指定のセリフ、後ろの地の文に違反がある
  assert.deepEqual(at("「村人A」\n村人Aが来た。", "村人A", "村人A", "太助"), [true, false]);
  // 地の文や、別のセリフの一部は、3字以上でも指定のセリフとみなさない
  assert.deepEqual(at("門の前に、村人A、来たる。", "村人A", "村人A"), [false]);
  assert.deepEqual(at("「昨日、村人Aが来たよ」", "村人A", "村人A"), [false]);
  assert.deepEqual(at("「昨日、村人A、来たよ」\n「おや、村人A？」", "村人A", "村人A"), [false, false]);
  // 文になっているセリフは、長いセリフの中で前後が切れていれば、指定のセリフとみなす
  assert.deepEqual(at("「ねえ、『鍵』は？ 村人Aを呼べ！」", "村人A", "村人Aを呼べ"), [true]);
  assert.deepEqual(at("「早く村人Aを呼べと言った」\n門の前に、村人Aを呼べ、とある。", "村人A", "村人Aを呼べ"), [false, false]);
  assert.deepEqual(at("「ねえ、それをよこせ！」", "それ", "それをよこせ"), [true]);
  assert.deepEqual(at("「昨日、町はずれの男、来たよ」", "町はずれの男", "町はずれの男"), [false]);
  // 内部の句読点と空白の違いも許す。行や括弧をまたぐものは別の言葉
  assert.deepEqual(at("「村人A……待ってくれ！」", "村人A", "村人A、待ってくれ"), [true]);
  assert.deepEqual(at("「おい、村人A　待ってくれ！」", "村人A", "村人A、待ってくれ"), [true]);
  assert.deepEqual(at("「村人A」\n「待ってくれ」", "村人A", "村人A、待ってくれ"), [false]);
  // 前後の句読点と空白の違いは、指定のセリフとみなす
  assert.deepEqual(at("「……村人Aを呼べ！」と叫んだ。", "村人A", "村人Aを呼べ"), [true]);
  // 種類の違う括弧の組は、セリフとみなさない
  assert.deepEqual(at("「村人A』", "村人A", "村人A"), [false]);
  assert.deepEqual(at("雨だった。", "村人A", "村人A"), []);
});

test("指定のセリフの後ろの地の文にも違反があれば、指摘は残し、セリフを変える修正案は取り消す", async () => {
  const e = episode(RULE, "「村人A」\n門の前に村人Aが来た。\n\nレオンは村を出た。");
  e.lines = ["「村人A」"];
  replies = { [CHECK]: { issues: [finding({ quote: "村人A", replacement: "太助" })] } };
  const s = await run(e, proofread);
  assert.deepEqual(s.chapters[0].issues.map((x) => [x.quote, x.replacement]), [["村人A", ""]]);
  assert.match(s.chapters[0].issues[0].problem, /指定のセリフを変えてしまう/);
});

test("セリフの括弧の決まりがあれば、括弧を変える修正案は取り消す", async () => {
  const e = episode(RULE, "『村人Aよ』と竜が言った。\n\nレオンは村を出た。");
  e.shared!.speechRules = [{ who: "竜", bracket: "『』" }];
  const quote = "『村人Aよ』と竜が言った。";
  for (const [replacement, kept] of [["「太助よ」と竜が言った。", ""], ["『太助よ』と竜が言った。", "『太助よ』と竜が言った。"]]) {
    replies = { [CHECK]: { issues: [finding({ quote, replacement })] } };
    assert.equal((await run(e, proofread)).chapters[0].issues[0].replacement, kept);
  }
  assert.match(promptOf(CHECK)!.user, /竜:必ず『』で書く/);
  // 数が同じでも、並びが入れ替われば違うものとする
  assert.ok(!sameBrackets("「あ」『い』", "『あ』「い」") && sameBrackets("「あ」『い』", "「う」と『え』"));
});

test("直す処理では、作者の指摘・指定のセリフ・禁止事項を決まり事より優先すると、決まり事の後に書く", () => {
  const text = rulesForFix([RULE]);
  const at = text.search(/作者の指摘・修正で正しくなった事実・指定のセリフ・禁止事項は、決まり事より優先する/);
  assert.ok(at > text.indexOf(RULE));
});

test("場面の指摘の修正案は、同じ文のある別の場面を書き換えない", () => {
  const issue = { quote: "村人Aが笑った。", problem: "", replacement: "太助が笑った。", applied: false };
  const ch = { ...episode().chapters[0], body: "村人Aが笑った。\n\n村人Aが笑った。", issues: [{ ...issue, scene: 1 }, issue] };
  assert.deepEqual(ch.issues.map((x) => countInScope(ch.body, x, x.quote)), [1, 2]);
  applyIssue(ch, 0);
  assert.equal(ch.body, "村人Aが笑った。\n\n太助が笑った。");
  revertIssue(ch, 0);
  assert.deepEqual([ch.body, ch.issues[0].applied], ["村人Aが笑った。\n\n村人Aが笑った。", false]);
  // 修正案が空なら何もせず、空行の入った修正案でも場面の数は変わらない
  const odd = { ...ch, issues: [{ ...issue, scene: 0, replacement: "" }, { ...issue, scene: 0, replacement: "太助が来た。\n\n太助が笑った。" }] };
  applyIssue(odd, 0);
  assert.deepEqual([odd.body, odd.issues[0].applied], [ch.body, false]);
  applyIssue(odd, 1);
  assert.equal(odd.body, "太助が来た。\n太助が笑った。\n\n村人Aが笑った。");
  revertIssue(odd, 1);
  assert.equal(odd.body, ch.body);
  assert.equal(odd.issues[1].replacement, "太助が来た。\n\n太助が笑った。");
  // 空白だけの行を含む空行が続いても、場面は分かれない
  for (const blank of ["\n \n \n", "\n\n\n\n", "\n　\n\t\n", "\r\n\r\n"]) {
    const c = { ...ch, issues: [{ ...issue, scene: 0, replacement: `太助が来た。${blank}太助が笑った。` }] };
    applyIssue(c, 0);
    assert.equal(splitScenes(c.body).length, 2);
    revertIssue(c, 0);
    assert.equal(c.body, ch.body);
  }
  // 空白だけの修正案と、整えると引用と同じになる修正案は、修正案とみなさない
  for (const replacement of ["", " \n　", "村人Aが笑った。\n"]) {
    const c = { ...ch, issues: [{ ...issue, scene: 0, replacement }] };
    applyIssue(c, 0);
    assert.deepEqual([hasFix(c.issues[0]), c.issues[0].applied, c.body], [false, false, ch.body]);
  }
  // 場面のない指摘(章ごとの校閲)は、これまでどおり章の最初の箇所に当てる
  applyIssue(ch, 1);
  assert.equal(ch.body, "太助が笑った。\n\n村人Aが笑った。");
});

test("決まり事がなければ、校閲でモデルを余分に呼ばない", async () => {
  await run(episode(), { kind: "proofread", index: 0, scene: 0 });
  assert.equal(promptOf(CHECK), undefined);
  assert.equal(calls.length, 2);
});

test("指定のセリフを変える修正案と、禁止事項に当たる修正案は取り消し、指摘だけ残す", async () => {
  const e = episode(RULE);
  e.lines = ["「おはよう」"];
  e.forbidden = "唐辛子の使用";
  replies = {
    [CHECK]: { issues: [finding({ replacement: "太助が唐辛子を鍋に入れた。" }), finding({ quote: "「おはよう」と村人Bが言った。", replacement: "「やあ」と次郎が言った。" })] },
    "禁止事項に反しているかを判定": { results: [{ id: 0, violates: true, item: "唐辛子の使用", reason: "" }] },
  };
  const s = await run(e, { kind: "proofread", index: 0, scene: 0 });
  assert.deepEqual(s.chapters[0].issues.map((x) => x.replacement), ["", ""]);
  assert.match(s.chapters[0].issues[0].problem, /禁止事項に当たる/);
  assert.match(s.chapters[0].issues[1].problem, /指定のセリフ/);
});

test("読み取れない答えは指摘にしない", () => {
  for (const raw of [null, {}, { issues: "x" }]) assert.equal(readRuleFindings(raw, [RULE]), null);
  for (const raw of [{ issues: [] }, { issues: [null, {}, finding({ quote: "" }), finding({ violates: "true" })] }]) assert.deepEqual(readRuleFindings(raw, [RULE]), []);
});
