// 校閲(直す所だけを受け取って当てる)のテスト(npm test)
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Settings, Story } from "../src/types.ts";
import { DEFAULT_SETTINGS, emptyBible } from "../src/types.ts";
import { runTask } from "../src/lib/pipeline.ts";
import { applyProofEdits } from "../src/lib/proofread.ts";

const TEXT = "雨が降っていた。\n「ここわ、店か」\n老人は頷ずいた。\n老人は笑った。\n老人は笑った。";

test("直す所だけを当て、ほかの文と段落は変えない", async () => {
  const r = await applyProofEdits(TEXT, [
    { quote: "「ここわ、店か」", replacement: "「ここは、店か」" },
    { quote: "老人は頷ずいた。", replacement: "老人は頷いた。" },
  ], []);
  assert.equal(r.text, "雨が降っていた。\n「ここは、店か」\n老人は頷いた。\n老人は笑った。\n老人は笑った。");
  assert.deepEqual([r.applied, r.skipped], [2, 0]);
});

test("当ててはいけない修正は見送る", async () => {
  const bad = [
    { quote: "本文にない文。", replacement: "別の文。" },
    { quote: "老人は笑った。", replacement: "老人は微笑んだ。" }, // 2回出てくる
    { quote: "雨が降っていた。", replacement: "" },
    { quote: "雨が降っていた。", replacement: "雨が降っていた。\n風も強い。" }, // 段落が増える
    { quote: "雨が降っていた。", replacement: "雨が降っていた。空は暗く、通りには誰もいなかった。" }, // 書き足し
    { quote: "雨が降っていた。", replacement: "雨が降っていた clogg。" },
    { quote: undefined, replacement: "何か" },
  ];
  const r = await applyProofEdits(TEXT, bad, []);
  assert.equal(r.text, TEXT);
  assert.deepEqual([r.applied, r.skipped], [0, bad.length]);
});

test("直していない文を挙げてきても、修正にも見送りにも数えない", async () => {
  const r = await applyProofEdits(TEXT, [{ quote: "雨が降っていた。", replacement: "雨が降っていた。" }], []);
  assert.deepEqual(r, { text: TEXT, applied: 0, skipped: 0 });
});

test("指定のセリフは、言葉も括弧も変えさせない", async () => {
  const text = "『ここわ俺の店だ』\n老人は頷ずいた。";
  const r = await applyProofEdits(text, [
    { quote: "『ここわ俺の店だ』", replacement: "『ここは俺の店だ』" },
    { quote: "『ここわ俺の店だ』", replacement: "「ここわ俺の店だ」" },
    { quote: "老人は頷ずいた。", replacement: "老人は頷いた。" },
  ], ["『ここわ俺の店だ』"]);
  assert.equal(r.text, "『ここわ俺の店だ』\n老人は頷いた。");
  assert.equal(r.skipped, 2);
});

test("禁止事項で断られた修正だけを見送り、ほかは当てる", async () => {
  const r = await applyProofEdits(TEXT, [
    { quote: "雨が降っていた。", replacement: "雪が降っていた。" },
    { quote: "老人は頷ずいた。", replacement: "老人は頷いた。" },
  ], [], async (_, after) => !after.includes("雪"));
  assert.ok(r.text.startsWith("雨が降っていた。") && r.text.includes("老人は頷いた。"));
  assert.deepEqual([r.applied, r.skipped], [1, 1]);
});

/** 1章に2場面(空行で区切る)の長編を、章ごと校閲する */
async function proofread(body: string, reply: (user: string) => string) {
  globalThis.fetch = (async (_url: string, init?: { body?: string }) => {
    const { messages } = JSON.parse(init?.body ?? "{}") as { messages: { content: string }[] };
    const content = messages[0].content.includes("経験豊富な校閲者") ? reply(messages[1].content) : '{"issues":[],"lines":[]}';
    return new Response(`${JSON.stringify({ message: { content } })}\n`, { status: 200 });
  }) as typeof fetch;
  let s = {
    version: 1, id: "t", createdAt: "", updatedAt: "", keywords: [], title: "題", tagline: "", genre: "", synopsis: "", characters: [], status: "done",
    bible: { ...emptyBible(), generated: true }, author: "", plan: { chapters: 1, scenes: 2, charsPerScene: 100 },
    chapters: [{ title: "章", plan: "", beats: ["一", "二"], body, sceneDone: 2, digest: "要約", proofread: false, issues: [] }],
  } as Story;
  const logs: string[] = [];
  const settings: Settings = { ...DEFAULT_SETTINGS, model: "test" };
  await runTask({ settings, signal: new AbortController().signal, get: () => s, update: (m) => { const n = structuredClone(s); m(n); s = n; }, stage: () => undefined, stream: () => undefined, log: (m) => void logs.push(m) }, { kind: "proofread", index: 0 });
  return { body: s.chapters[0].body, logs };
}

test("章ごとの校閲で、場面の区切りの空行を保つ", async () => {
  const fix = await proofread("老人は頷ずいた。\n雨だった。\n\n朝になった。\n晴れていた。", () =>
    JSON.stringify({ edits: [{ quote: "老人は頷ずいた。", replacement: "老人は頷いた。" }] }));
  assert.equal(fix.body, "老人は頷いた。\n雨だった。\n\n朝になった。\n晴れていた。");
  assert.ok(fix.logs.some((l) => l.includes("修正:1箇所")));
  const none = "雨だった。\n\n朝になった。\n\n夜になった。";
  assert.equal((await proofread(none, () => '{"edits":[]}')).body, none);
});

test("答えを読み取れなかったときは、本文を変えずに知らせる", async () => {
  const r = await proofread("雨だった。", () => "これは JSON ではない");
  assert.equal(r.body, "雨だった。");
  assert.ok(r.logs.some((l) => l.includes("校閲できませんでした")));
});
