// 物語全体での決まり事のテスト(npm test)
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { Anthology, Correction, Settings, Story } from "../src/types.ts";
import { DEFAULT_SETTINGS } from "../src/types.ts";
import { parseRules, readRuleFindings, rulesBlock, rulesForFix } from "../src/lib/rules.ts";
import { conceptRequestFor, duplicateAnthology, sharedContextFor } from "../src/lib/anthology.ts";
import { createAnthology } from "../src/lib/storage.ts";
import { generateCast, generateEntries, pullConcept, runTask, type Ctx, type Task } from "../src/lib/pipeline.ts";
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
  // 無視した指摘は、校閲し直しても出さない
  s.chapters[0].issues[0].state = "ignored";
  assert.equal((await run(s, { kind: "proofread", index: 0, scene: 0 })).chapters[0].issues.length, 0);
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
  for (const raw of [null, {}, { issues: "x" }, { issues: [null, {}, finding({ quote: "" }), finding({ violates: "true" })] }]) assert.deepEqual(readRuleFindings(raw, [RULE]), []);
});
