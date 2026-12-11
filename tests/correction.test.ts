// 本文への指摘 → 直し方の提案 → 書き直し → 以降の話の確認、の流れのテスト(npm test)
// モデルの呼び出し(Ollama の /api/chat)は、プロンプトを見て決まった答えを返すものに差し替える。
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { Anthology, Correction, Settings, Story } from "../src/types.ts";
import { DEFAULT_SETTINGS, emptyBible } from "../src/types.ts";
import { runTask, type Ctx } from "../src/lib/pipeline.ts";
import {
  addCorrection,
  adoptDraft,
  adoptInSeries,
  historyOf,
  restoreHistory,
  impactClean,
  impactFailures,
  partialWarning,
  revertInSeries,
  applyEdits,
  applyImpactOutline,
  applyImpactPartial,
  draftIsStale,
  impactRewriteCorrection,
  impactSourceOf,
  latestApplied,
  modeOf,
  outlineChanges,
  revertCorrection,
  impactIsStale,
  settleImpacts,
} from "../src/lib/correction.ts";
import { recordHistory, resetEpisode } from "../src/lib/anthology.ts";
import { swapStory } from "../src/lib/previous.ts";

// ---------------------------------------------------------------- モデルの代わり

type Message = { role: string; content: string };
type Reply = (system: string, user: string) => unknown;

/** 呼ばれたプロンプト(system の書き出し、user 全文) */
let calls: { system: string; user: string }[] = [];
let replies: { when: string; reply: Reply }[] = [];

const on = (when: string, reply: Reply) => replies.push({ when, reply });

globalThis.fetch = (async (_url: string, init?: { body?: string }) => {
  const body = JSON.parse(init?.body ?? "{}") as { messages: Message[] };
  const system = body.messages.find((m) => m.role === "system")?.content ?? "";
  const user = body.messages.find((m) => m.role === "user")?.content ?? "";
  calls.push({ system, user });
  const hit = replies.find((r) => system.includes(r.when));
  if (!hit) throw new Error(`想定していないプロンプト:${system.slice(0, 80)}`);
  const out = hit.reply(system, user);
  const content = typeof out === "string" ? out : JSON.stringify(out);
  return new Response(`${JSON.stringify({ message: { content } })}\n`, { status: 200 });
}) as typeof fetch;

const settings: Settings = { ...DEFAULT_SETTINGS, model: "test" };

function ctxOf(story: Story): Ctx & { logs: string[] } {
  let s = story;
  const logs: string[] = [];
  return {
    settings,
    signal: new AbortController().signal,
    get: () => s,
    update: (m) => {
      const next = structuredClone(s);
      m(next);
      s = next;
    },
    stage: () => undefined,
    stream: () => undefined,
    log: (msg) => void logs.push(msg),
    logs,
  };
}

// ---------------------------------------------------------------- 小さな連載(3話でサイゼがレオンに同行してしまった)

const SAIZE_JOINS = "「俺も行く」サイゼはそう言って、レオンの隣に並んだ。";
const EP3 = [
  "レオンは村の外れで剣を研いでいた。明日には旅立つつもりだった。",
  `村の門でサイゼが待っていた。${SAIZE_JOINS}二人は朝の街道を歩き出した。`,
];
const EP4 = [
  "峠の夜は冷えた。サイゼが指先に火を灯し、焚き火を起こした。レオンは黙って手をかざした。",
  "翌朝、レオンは泉で水を汲み、ひとりで峠を下った。",
];

function episode(id: string, index: number, title: string, synopsis: string, scenes: string[]): Story {
  return {
    version: 1,
    id,
    form: "short",
    createdAt: "",
    updatedAt: "",
    keywords: [],
    title,
    tagline: "",
    genre: "",
    synopsis,
    characters: [],
    status: "done",
    bible: {
      ...emptyBible(),
      generated: true,
      characters: [
        { name: "レオン", reading: "", role: "主人公", age: "", appearance: "", personality: "", speech: "", background: "", relations: "", notes: "" },
        { name: "サイゼ", reading: "", role: "魔法使い", age: "", appearance: "", personality: "", speech: "", background: "", relations: "", notes: "火と水の魔法を使う。レオンに同行している" },
      ],
    },
    chapters: [
      {
        title,
        plan: synopsis,
        beats: scenes.map((_, i) => `場面${i + 1}の展開${i === 1 && index === 2 ? "。サイゼがレオンに同行する" : ""}`),
        body: scenes.join("\n\n"),
        sceneDone: scenes.length,
        digest: synopsis,
        proofread: true,
        issues: [],
        sceneTitles: scenes.map((_, i) => `第${i + 1}回`),
      },
    ],
    plan: { chapters: 1, scenes: scenes.length, charsPerScene: 60 },
    author: "",
    shared: {
      characters: [],
      world: "",
      avoidNames: [],
      previous: "",
      serial: { index, total: 5, scenes: scenes.length, chars: 60 },
    },
  };
}

/** 校閲・要約など、書き直しの途中で呼ばれるものの答え */
function commonReplies() {
  // 本文の校閲は、受け取った本文をそのまま返す
  on("修正後の本文だけを出力", (_s, user) => user.slice(user.indexOf("【本文】\n") + "【本文】\n".length));
  on("本文と設定資料の矛盾を点検", () => ({ issues: [] }));
  on("章を正確に要約", () => ({ digest: "要約" }));
  on("各回のサブタイトル", () => ({ titles: ["旅立ち", "ひとりの街道"] }));
}

beforeEach(() => {
  calls = [];
  replies = [];
});

// ---------------------------------------------------------------- 流れ

test("指摘 → 直し方の提案 → 1話の書き直し → 採用 → 以降の話の確認 → 部分修正 → 元に戻す", async () => {
  commonReplies();
  on("どの範囲を直すのがよいか", () => ({ mode: "episode", scene: 0, reason: "同行するかどうかで、後の場面の流れが変わる" }));
  on("構成と設定資料を見直します", () => ({
    change: "サイゼはレオンに同行せず、村に残った。以後、レオンは火と水の魔法を使えない。",
    synopsis: "レオンはひとりで旅立つ。サイゼは村に残る。",
    plan: "レオンはひとりで旅立つ。",
    beats: ["場面1の展開", "サイゼは村に残り、レオンはひとりで旅立つ"],
    notes: [{ name: "サイゼ", notes: "火と水の魔法を使う。村に残った" }],
  }));
  // 本文の執筆(修正の指示が渡っていることも確かめる)
  on("本文を一場面ずつ執筆", (_s, user) =>
    user.includes("サイゼは村に残り")
      ? "村の門でサイゼが手を振った。「気をつけてな」レオンはひとりで朝の街道を歩き出した。振り返ると、サイゼの姿はもう小さかった。"
      : "レオンは村の外れで剣を研いでいた。明日には旅立つつもりだった。荷物はもうまとめてある。窓の外では風が鳴っていた。",
  );

  const ep3 = episode("e3", 2, "旅立ち", "レオンはサイゼと旅立つ。", EP3);
  const ctx = ctxOf(ep3);
  let id = "";
  ctx.update((s) => void (id = addCorrection(s, { note: "サイゼはここでレオンに同行しない。村に残る。", quote: SAIZE_JOINS, scene: 1, offset: EP3[1].indexOf(SAIZE_JOINS) }).id));

  // 直し方の提案
  await runTask(ctx, { kind: "fixSuggest", id });
  const suggested = ctx.get().corrections![0];
  assert.equal(suggested.suggested?.mode, "episode");
  // 範囲を選んだ指摘は、その場面を書き直す場面にする
  assert.equal(suggested.suggested?.scene, 1);
  assert.equal(modeOf(suggested), "episode");

  // 修正案を作る(本文はまだ変わらない)
  await runTask(ctx, { kind: "fixDraft", id });
  const c = ctx.get().corrections![0];
  assert.ok(c.draft, "修正案ができている");
  assert.equal(ctx.get().chapters[0].body, EP3.join("\n\n"), "採用するまで本文は変わらない");
  assert.match(c.draft!.body, /ひとりで朝の街道/);
  assert.doesNotMatch(c.draft!.body, /俺も行く/);
  assert.deepEqual(c.draft!.beats, ["場面1の展開", "サイゼは村に残り、レオンはひとりで旅立つ"]);
  assert.deepEqual(c.draft!.notes, [{ name: "サイゼ", notes: "火と水の魔法を使う。村に残った" }]);
  assert.equal(c.draft!.change, "サイゼはレオンに同行せず、村に残った。以後、レオンは火と水の魔法を使えない。");
  // 執筆と校閲に、作者の修正の指示が渡っている
  const written = calls.filter((x) => x.system.includes("本文を一場面ずつ執筆"));
  assert.equal(written.length, 2);
  assert.ok(written.every((x) => x.user.includes("【作者の修正の指示(最優先)】") && x.user.includes("同行しない")));
  assert.ok(calls.filter((x) => x.system.includes("本文と設定資料の矛盾を点検")).every((x) => x.user.includes("【作者の修正の指示(最優先)】")));
  // 修正の指示は、保存する話には残らない
  assert.equal(ctx.get().chapters[0].revision, undefined);

  // 採用する
  const source = impactSourceOf(ctx.get(), c);
  ctx.update((s) => assert.ok(adoptDraft(s, id)));
  const adopted = ctx.get();
  assert.match(adopted.chapters[0].body, /ひとりで朝の街道/);
  assert.equal(adopted.synopsis, "レオンはひとりで旅立つ。サイゼは村に残る。");
  assert.equal(adopted.chapters[0].plan, "レオンはひとりで旅立つ。");
  assert.equal(adopted.bible.characters[1].notes, "火と水の魔法を使う。村に残った");
  assert.equal(adopted.corrections![0].state, "applied");
  assert.equal(adopted.corrections![0].change, source.change);
  assert.equal(adopted.corrections![0].before?.chapter.body, EP3.join("\n\n"), "採用する前の本文を残している");

  // 以降の話(4話)を確認する
  on("後の話の本文に矛盾", (_s, user) => {
    const scene = user.slice(user.indexOf("【点検する本文:"));
    return scene.includes("サイゼが指先に火を灯し")
      ? {
          issues: [{ quote: "サイゼが指先に火を灯し、焚き火を起こした。", problem: "サイゼは同行していないのに、火の魔法を使っている", replacement: "レオンは火打ち石を何度も打ち、ようやく焚き火を起こした。" }],
          rewrite: false,
          reason: "サイゼの火の魔法",
        }
      : { issues: [], rewrite: false, reason: "" };
  });
  on("後の話の企画や設定に矛盾", () => ({
    conflict: true,
    reason: "あらすじでサイゼが同行している",
    synopsis: "レオンはひとりで峠を越える。",
    plan: "",
    beats: [],
    notes: [{ name: "サイゼ", notes: "村に残っている" }],
  }));
  const ep4 = episode("e4", 3, "峠", "レオンとサイゼは峠を越える。", EP4);
  const ctx4 = ctxOf(ep4);
  await runTask(ctx4, { kind: "impact", source });
  const report = ctx4.get().impact!;
  assert.equal(report.source.correctionId, id);
  assert.equal(report.items.length, 1);
  assert.equal(report.items[0].scene, 0);
  assert.equal(report.items[0].auto, true);
  assert.equal(report.rewrite, false);
  assert.equal(report.outline?.synopsis, "レオンはひとりで峠を越える。");
  assert.equal(report.outline?.plan, undefined, "空の答えは、変えないものとして扱う");
  assert.match(calls.find((x) => x.system.includes("後の話の本文に矛盾"))!.user, /以後、レオンは火と水の魔法を使えない/);
  // 確認しただけでは当てない
  assert.equal(ctx4.get().chapters[0].body, EP4.join("\n\n"));

  // 4話:部分修正を当てる → あらすじの更新案を当てる → 元に戻す
  ctx4.update((s) => void applyImpactPartial(s, []));
  assert.match(ctx4.get().chapters[0].body, /火打ち石/);
  assert.doesNotMatch(ctx4.get().chapters[0].body, /指先に火を灯し/);
  assert.equal(ctx4.get().impact?.decision, "partial");
  assert.equal(ctx4.get().chapters[0].sceneProofread?.[0], false, "書き換えた場面は未校閲に戻す");
  assert.equal(ctx4.get().chapters[0].sceneProofread?.[1], true);
  ctx4.update((s) => void applyImpactOutline(s));
  assert.equal(ctx4.get().synopsis, "レオンはひとりで峠を越える。");
  assert.equal(ctx4.get().bible.characters[1].notes, "村に残っている");
  // 最後に採用したもの(更新案)から戻す
  const last = latestApplied(ctx4.get())!;
  ctx4.update((s) => void revertCorrection(s, last.id));
  assert.equal(ctx4.get().synopsis, "レオンとサイゼは峠を越える。");
  assert.match(ctx4.get().chapters[0].body, /火打ち石/, "部分修正はまだ残っている");
  // 4話を直した内容で、さらに後の話を確かめられる
  const follow = ctx4.get().corrections!.find((x) => x.state === "applied" && x.origin?.correctionId === id)!;
  assert.equal(impactSourceOf(ctx4.get(), follow).episodeId, "e4");
});

test("後の話の書き直しは、影響の確認の結果から1話の書き直しとして作る", () => {
  const ep4 = episode("e4", 3, "峠", "レオンとサイゼは峠を越える。", EP4);
  ep4.impact = {
    source: { episodeId: "e3", correctionId: "c3", title: "旅立ち", change: "サイゼは村に残った" },
    checkedAt: "",
    items: [{ quote: "サイゼが指先に火を灯し", problem: "同行していない", replacement: "", scene: 0, auto: false }],
    rewrite: true,
    reason: "",
  };
  const id = impactRewriteCorrection(ep4)!;
  const c = ep4.corrections!.find((x) => x.id === id)!;
  assert.equal(modeOf(c), "episode");
  assert.equal(c.origin?.correctionId, "c3");
  assert.match(c.note, /サイゼは村に残った/);
  assert.match(c.note, /場面1「サイゼが指先に火を灯し」/);
  assert.equal(ep4.impact.decision, "rewrite");
});

test("範囲を選んだ部分修正は、その範囲だけを置き換え、採用するまで本文を変えない", async () => {
  commonReplies();
  on("構成と設定資料を見直します", () => ({ change: "サイゼは村に残った", synopsis: "", plan: "", beats: [], notes: [] }));
  on("本文の一部だけを書き直します", (_s, user) => {
    assert.match(user, /【直す箇所】\n「俺も行く」/);
    return { replacement: "「俺は行かない」サイゼはそう言って、レオンを見送った。" };
  });
  const ep3 = episode("e3", 2, "旅立ち", "レオンはサイゼと旅立つ。", EP3);
  const ctx = ctxOf(ep3);
  let id = "";
  ctx.update((s) => void (id = addCorrection(s, { note: "同行しない", quote: SAIZE_JOINS, scene: 1, offset: EP3[1].indexOf(SAIZE_JOINS), mode: "partial" }).id));
  await runTask(ctx, { kind: "fixDraft", id });
  const d = ctx.get().corrections![0].draft!;
  assert.equal(d.mode, "partial");
  assert.equal(d.edits?.length, 1);
  assert.equal(d.body, [EP3[0], EP3[1].replace(SAIZE_JOINS, "「俺は行かない」サイゼはそう言って、レオンを見送った。")].join("\n\n"));
  assert.equal(d.synopsis, undefined, "変えないものは修正案に入れない");
  assert.equal(ctx.get().chapters[0].body, EP3.join("\n\n"));
  // 修正案を作った後に本文を手で直したら、分かるようにする
  assert.equal(draftIsStale(ctx.get(), d), false);
  ctx.update((s) => void (s.chapters[0].body += "追記。"));
  assert.equal(draftIsStale(ctx.get(), d), true);
  // 取り消せば、本文はそのまま
  ctx.update((s) => {
    const c = s.corrections![0];
    c.state = "cancelled";
    delete c.draft;
  });
  assert.equal(ctx.get().chapters[0].body, EP3.join("\n\n") + "追記。");
});

test("書き直しでも禁止事項を守る:禁じた行為を書き込む部分修正は当てない", async () => {
  commonReplies();
  on("構成と設定資料を見直します", () => ({ change: "スープの味付けを変える", synopsis: "", plan: "", beats: [], notes: [] }));
  on("本文の直す箇所と修正案を挙げます", () => ({
    issues: [
      { quote: "レオンは村の外れで剣を研いでいた。", problem: "料理の場面にする", replacement: "レオンはスープに唐辛子を刻んで入れた。" },
      { quote: "二人は朝の街道を歩き出した。", problem: "時間", replacement: "二人は昼の街道を歩き出した。" },
    ],
  }));
  on("禁止事項に反しているかを判定", (_s, user) => {
    const n = (user.match(/■id \d+/g) ?? []).length;
    return { results: Array.from({ length: n }, (_, id) => ({ id, violates: true, item: "唐辛子の使用", reason: "料理に入れている" })) };
  });
  const ep3 = episode("e3", 2, "旅立ち", "レオンはサイゼと旅立つ。", EP3);
  ep3.forbidden = "唐辛子の使用";
  const ctx = ctxOf(ep3);
  let id = "";
  ctx.update((s) => void (id = addCorrection(s, { note: "味付け", quote: "", mode: "partial" }).id));
  await runTask(ctx, { kind: "fixDraft", id });
  const d = ctx.get().corrections![0].draft!;
  assert.doesNotMatch(d.body, /唐辛子/);
  assert.match(d.body, /昼の街道/, "禁止事項に当たらない置き換えは当てる");
  assert.equal(d.skipped?.length, 1);
  assert.match(d.skipped![0].reason, /禁止事項/);
});

test("影響の確認でも、禁止事項に当たる修正案は当てる対象にしない", async () => {
  commonReplies();
  on("後の話の本文に矛盾", (_s, user) =>
    user.includes("【点検する本文:場面1】")
      ? { issues: [{ quote: "サイゼが指先に火を灯し、焚き火を起こした。", problem: "同行していない", replacement: "レオンは唐辛子を焚き火に入れた。" }], rewrite: false, reason: "" }
      : { issues: [], rewrite: false, reason: "" },
  );
  on("後の話の企画や設定に矛盾", () => ({ conflict: false, reason: "", synopsis: "", plan: "", beats: [], notes: [] }));
  on("禁止事項に反しているかを判定", (_s, user) => {
    const n = (user.match(/■id \d+/g) ?? []).length;
    return { results: Array.from({ length: n }, (_, id) => ({ id, violates: true, item: "唐辛子の使用", reason: "使っている" })) };
  });
  const ep4 = episode("e4", 3, "峠", "峠を越える。", EP4);
  ep4.forbidden = "唐辛子の使用";
  const ctx = ctxOf(ep4);
  await runTask(ctx, { kind: "impact", source: { episodeId: "e3", correctionId: "c", title: "旅立ち", change: "サイゼは村に残った" } });
  const r = ctx.get().impact!;
  assert.equal(r.items.length, 1);
  assert.equal(r.items[0].auto, false);
  assert.equal(r.items[0].replacement, "");
  assert.match(r.items[0].note ?? "", /禁止事項/);
  assert.equal(r.outline, undefined);
  assert.equal(applyImpactPartial(ctx.get(), []), undefined, "当てられるものがなければ何もしない");
});

// ---------------------------------------------------------------- 話の書き換え

test("置き換えは、1箇所に決まるものだけを当てる", () => {
  const body = "あいう。かきく。\n\nあいう。さしす。あいう。";
  const r = applyEdits(
    body,
    [
      { quote: "かきく。", replacement: "かけこ。", scene: 0 },
      { quote: "あいう。", replacement: "えお。", scene: 1 },
    ],
    [],
  );
  assert.equal(r.body, "あいう。かけこ。\n\nあいう。さしす。あいう。");
  assert.equal(r.skipped.length, 1);
  // 選んだ範囲の位置が分かれば、同じ文がいくつあっても当てられる
  const r2 = applyEdits(body, [{ quote: "あいう。", replacement: "えお。", scene: 1 }], [], 8);
  assert.equal(r2.body, "あいう。かきく。\n\nあいう。さしす。えお。");
  // 置き換えに空行があっても、場面は分かれない
  const r3 = applyEdits(body, [{ quote: "かきく。", replacement: "か。\n\nき。", scene: 0 }], []);
  assert.equal(r3.body, "あいう。か。\nき。\n\nあいう。さしす。あいう。");
  // 指定のセリフを消す置き換えは当てない
  const r4 = applyEdits("「行こう」と彼は言った。", [{ quote: "「行こう」と彼は言った。", replacement: "彼は黙った。", scene: 0 }], ["「行こう」"]);
  assert.equal(r4.applied.length, 0);
  // 本文にない英字が混じった修正案(モデルの出力の崩れ)は当てない。本文にある英字はよい
  const r5 = applyEdits("音だけだ。HPが減る。", [{ quote: "音だけだ。", replacement: "音だけだ clogg", scene: 0 }], []);
  assert.equal(r5.applied.length, 0);
  assert.match(r5.skipped[0].reason, /英字/);
  const r6 = applyEdits("音だけだ。HPが減る。", [{ quote: "音だけだ。", replacement: "音とHPだけだ。", scene: 0 }], []);
  assert.equal(r6.applied.length, 1);
});

test("構成の見直しは、元と違うものだけを残し、場面の数は変えない", () => {
  const s = episode("e", 0, "t", "あらすじ", ["a", "b"]);
  assert.deepEqual(outlineChanges(s, { synopsis: "あらすじ", plan: " ", beats: ["x"], notes: [{ name: "だれか", notes: "x" }] }), {});
  assert.deepEqual(outlineChanges(s, { beats: ["", "新しい展開"], notes: [{ name: "サイゼ", notes: "村に残る" }] }), {
    beats: ["場面1の展開", "新しい展開"],
    notes: [{ name: "サイゼ", notes: "村に残る" }],
  });
});

test("元に戻すと、その後に採用した修正も取り消し扱いになる", () => {
  const s = episode("e", 0, "t", "あらすじ", ["一。", "二。"]);
  const apply = (note: string, body: string): Correction => {
    const c = addCorrection(s, { note, quote: "" });
    c.draft = { mode: "partial", body, change: note, createdAt: "" };
    adoptDraft(s, c.id);
    // 採用の時刻が同じにならないように
    c.appliedAt = `2026-12-09T00:00:0${s.corrections!.length}Z`;
    return c;
  };
  const first = apply("1回目", "一、直した。\n\n二。");
  apply("2回目", "一、直した。\n\n二、直した。");
  assert.equal(latestApplied(s)?.note, "2回目");
  assert.ok(revertCorrection(s, first.id));
  assert.equal(s.chapters[0].body, "一。\n\n二。");
  assert.deepEqual(
    s.corrections!.map((c) => c.state),
    ["reverted", "reverted"],
  );
  assert.equal(latestApplied(s), undefined);
});

// ---------------------------------------------------------------- 確認の失敗・経緯の戻し(レビューの指摘)

const SOURCE = { episodeId: "e3", correctionId: "c", title: "旅立ち", change: "サイゼは村に残った" };

test("以降の話の確認で、確認できなかった場面があれば成功扱いにせず、どの場面かを残す", async () => {
  commonReplies();
  // 場面1はモデルの出力が壊れていて読めない(やり直しても同じ)。場面2には食い違いがある
  on("後の話の本文に矛盾", (_s, user) =>
    user.includes("【点検する本文:場面1】")
      ? "{壊れた出力"
      : { issues: [{ quote: "レオンは泉で水を汲み", problem: "水の魔法がない", replacement: "レオンは泉で水を汲み" }], rewrite: false, reason: "" },
  );
  on("後の話の企画や設定に矛盾", () => "{壊れた出力");
  const ctx = ctxOf(episode("e4", 3, "峠", "峠を越える。", EP4));
  await runTask(ctx, { kind: "impact", source: SOURCE });
  const r = ctx.get().impact!;
  assert.deepEqual(r.failed, { scenes: [0], outline: true });
  assert.equal(r.items.length, 1, "確認できた場面の指摘は残す");
  assert.equal(impactFailures(r, (si) => `${si + 1}回目`), "1回目、あらすじ・構成・設定資料");
  assert.equal(impactClean(r), false);
  assert.ok(ctx.logs.some((l) => l.includes("確認できなかったところがあります(場面1、あらすじ・構成・設定資料)")));
  assert.ok(!ctx.logs.some((l) => l.includes("見つかりませんでした")));
});

test("以降の話の確認がすべて失敗したら、「食い違いなし」にしない", async () => {
  commonReplies();
  on("後の話の本文に矛盾", () => "{壊れた出力");
  on("後の話の企画や設定に矛盾", () => ({ conflict: false, reason: "", synopsis: "", plan: "", beats: [], notes: [] }));
  const ctx = ctxOf(episode("e4", 3, "峠", "峠を越える。", EP4));
  await runTask(ctx, { kind: "impact", source: SOURCE });
  const r = ctx.get().impact!;
  assert.deepEqual(r.failed, { scenes: [0, 1], outline: false });
  assert.equal(r.items.length, 0);
  assert.equal(impactClean(r), false);
  assert.ok(ctx.logs.some((l) => l.includes("確認できなかったところがあります(場面1、場面2)")));
  assert.ok(!ctx.logs.some((l) => l.includes("見つかりませんでした")));
  // すべて確認できて食い違いがなければ、食い違いなし
  replies = [];
  commonReplies();
  on("後の話の本文に矛盾", () => ({ issues: [], rewrite: false, reason: "" }));
  on("後の話の企画や設定に矛盾", () => ({ conflict: false, reason: "", synopsis: "", plan: "", beats: [], notes: [] }));
  await runTask(ctx, { kind: "impact", source: SOURCE });
  assert.equal(ctx.get().impact!.failed, undefined);
  assert.equal(impactClean(ctx.get().impact!), true);
  assert.ok(ctx.logs.at(-1)!.includes("見つかりませんでした"));
});

test("書き直しをすすめるのは、置き換えでは直せない食い違いが多いときだけ", async () => {
  commonReplies();
  on("後の話の企画や設定に矛盾", () => ({ conflict: false, reason: "", synopsis: "", plan: "", beats: [], notes: [] }));
  // 修正案はあるが、引用が本文と一致しない(当てられない)ものが3件:書き直しはすすめない
  on("後の話の本文に矛盾", (_s, user) =>
    user.includes("【点検する本文:場面1】")
      ? { issues: ["一", "二", "三"].map((k) => ({ quote: `本文にない文${k}`, problem: "食い違い", replacement: "直した文" })), rewrite: false, reason: "" }
      : { issues: [], rewrite: false, reason: "" },
  );
  const ctx = ctxOf(episode("e4", 3, "峠", "峠を越える。", EP4));
  await runTask(ctx, { kind: "impact", source: SOURCE });
  assert.equal(ctx.get().impact!.items.filter((x) => !x.auto).length, 3);
  assert.equal(ctx.get().impact!.rewrite, false);
  // 置き換えでは直せない(修正案がない)ものが3件:書き直しをすすめる
  replies = [];
  commonReplies();
  on("後の話の企画や設定に矛盾", () => ({ conflict: false, reason: "", synopsis: "", plan: "", beats: [], notes: [] }));
  on("後の話の本文に矛盾", (_s, user) =>
    user.includes("【点検する本文:場面1】")
      ? { issues: ["サイゼが指先に火を灯し", "焚き火を起こした", "レオンは黙って"].map((quote) => ({ quote, problem: "食い違い", replacement: "" })), rewrite: false, reason: "" }
      : { issues: [], rewrite: false, reason: "" },
  );
  await runTask(ctx, { kind: "impact", source: SOURCE });
  assert.equal(ctx.get().impact!.rewrite, true);
});

test("影響の確認:禁止事項の行為ではない言及を消す修正案は、判定できなかったとは書かずに当てない。あらすじの確認にも禁止事項を渡す", async () => {
  commonReplies();
  on("後の話の本文に矛盾", (_s, user) =>
    user.includes("【点検する本文:場面1】")
      ? { issues: [{ quote: "棚の唐辛子を確かめた。", problem: "食い違い", replacement: "棚を確かめた。" }], rewrite: false, reason: "" }
      : { issues: [], rewrite: false, reason: "" },
  );
  on("後の話の企画や設定に矛盾", () => ({ conflict: false, reason: "", synopsis: "", plan: "", beats: [], notes: [] }));
  on("禁止事項に反しているかを判定", (_s, user) => {
    const n = (user.match(/■id \d+/g) ?? []).length;
    return { results: Array.from({ length: n }, (_, id) => ({ id, violates: false, item: "", reason: "在庫の確認" })) };
  });
  const ep4 = episode("e4", 3, "峠", "峠を越える。", ["峠の夜は冷えた。棚の唐辛子を確かめた。", EP4[1]]);
  ep4.forbidden = "唐辛子の使用";
  const ctx = ctxOf(ep4);
  await runTask(ctx, { kind: "impact", source: SOURCE });
  const it = ctx.get().impact!.items[0];
  assert.equal(it.auto, false);
  assert.match(it.note ?? "", /禁止事項の行為ではない記述を消す/);
  assert.doesNotMatch(it.note ?? "", /判定できなかった/);
  assert.match(calls.find((x) => x.system.includes("後の話の企画や設定に矛盾"))!.user, /禁止事項\(唐辛子の使用\)に当たる出来事を入れない/);
});

test("部分修正の修正案も、校閲と同じく禁止事項の行為ではない言及を消すものは当てない", async () => {
  commonReplies();
  on("構成と設定資料を見直します", () => ({ change: "棚を片付けた", synopsis: "", plan: "", beats: [], notes: [] }));
  on("本文の直す箇所と修正案を挙げます", () => ({
    issues: [{ quote: "棚の唐辛子を確かめた。", problem: "不要", replacement: "棚を確かめた。" }],
  }));
  on("禁止事項に反しているかを判定", (_s, user) => {
    const n = (user.match(/■id \d+/g) ?? []).length;
    return { results: Array.from({ length: n }, (_, id) => ({ id, violates: false, item: "", reason: "" })) };
  });
  const ep = episode("e3", 2, "旅立ち", "旅立つ。", ["レオンは厨房に入った。棚の唐辛子を確かめた。", EP3[1]]);
  ep.forbidden = "唐辛子の使用";
  const ctx = ctxOf(ep);
  let id = "";
  ctx.update((s) => void (id = addCorrection(s, { note: "棚の描写は要らない", quote: "", mode: "partial" }).id));
  await runTask(ctx, { kind: "fixDraft", id });
  const d = ctx.get().corrections![0].draft!;
  assert.match(d.body, /棚の唐辛子を確かめた/);
  assert.equal(d.edits?.length, 0);
  assert.match(d.skipped![0].reason, /禁止事項の行為ではない記述を消して/);
});

test("採用した修正の前に戻すと、その話の共通の経緯も採用する前に戻る", () => {
  const ep3 = episode("e3", 2, "旅立ち", "旅立つ。", EP3);
  const ep4 = episode("e4", 3, "峠", "峠を越える。", EP4);
  const a = {
    version: 1,
    kind: "anthology",
    id: "a",
    createdAt: "",
    updatedAt: "",
    title: "",
    keywords: [],
    note: "",
    author: "",
    plan: { scenes: 2, charsPerScene: 60 },
    episodes: [ep3, ep4],
    format: "kakuyomu",
    cast: [
      { ...ep3.bible.characters[1], id: "saize", history: [{ episodeId: "e3", text: "レオンに同行した" }, { episodeId: "e4", text: "峠で火を灯した" }] },
      { ...ep3.bible.characters[0], id: "leon", history: [] },
    ],
    shared: { items: [{ id: "i", name: "地図", description: "", notes: "", history: [] }] },
  } as Anthology;
  const c = addCorrection(ep3, { note: "同行しない", quote: "" });
  c.draft = { mode: "partial", body: "レオンはひとりで旅立った。\n\nサイゼは村に残った。", change: "サイゼは村に残った", createdAt: "" };
  adoptInSeries(a, 0, (s) => void adoptDraft(s, c.id));
  assert.deepEqual(a.episodes[0].corrections![0].before?.history, [{ id: "saize", name: "サイゼ", text: "レオンに同行した" }]);
  // 採用の後に、書き直した本文から経緯を作り直す(アプリでは refresh の後に行う)
  recordHistory(a, "e3", [
    { name: "サイゼ", change: "村に残った" },
    { name: "レオン", change: "ひとりで旅立った" },
    { name: "地図", change: "レオンが持って出た" },
  ]);
  assert.equal(historyOf(a, "e3").length, 3);
  // 戻すと、本文と一緒に経緯も戻る。ほかの話の経緯は変えない
  assert.deepEqual(revertInSeries(a, 0, c.id), { reverted: true, historyRestored: true });
  assert.equal(a.episodes[0].chapters[0].body, EP3.join("\n\n"));
  assert.deepEqual(historyOf(a, "e3"), [{ id: "saize", name: "サイゼ", text: "レオンに同行した" }]);
  assert.deepEqual(historyOf(a, "e4"), [{ id: "saize", name: "サイゼ", text: "峠で火を灯した" }]);
  assert.deepEqual(a.cast![1].history, []);
  assert.deepEqual(a.shared!.items![0].history, []);
  // 経緯の控えがない(以前に採用した)ものは、呼ぶ側で作り直すよう知らせる
  const old = addCorrection(ep4, { note: "古い", quote: "" });
  old.draft = { mode: "partial", body: "直した。", change: "", createdAt: "" };
  adoptDraft(ep4, old.id);
  assert.deepEqual(revertInSeries(a, 1, old.id), { reverted: true, historyRestored: false });
});

test("戻すときの経緯は id で対応させ、同じ名前の共通設定があっても重ねて付けない", () => {
  const ep = episode("e3", 2, "旅立ち", "旅立つ。", EP3);
  const blank = { reading: "", role: "", age: "", appearance: "", personality: "", speech: "", background: "", relations: "", notes: "" };
  const a = {
    version: 1,
    kind: "anthology",
    id: "a",
    createdAt: "",
    updatedAt: "",
    title: "",
    keywords: [],
    note: "",
    author: "",
    plan: { scenes: 2, charsPerScene: 60 },
    episodes: [ep],
    format: "kakuyomu",
    // 同じ名前の共通設定が2つ(人物と品物)。この話の経緯は、品物の方にだけある
    cast: [{ ...blank, name: "サイゼ", id: "person", history: [] }],
    shared: { items: [{ id: "item", name: "サイゼ", description: "", notes: "", history: [{ episodeId: "e3", text: "鍋に名前を付けた" }] }] },
  } as Anthology;
  const c = addCorrection(ep, { note: "直す", quote: "" });
  c.draft = { mode: "partial", body: "直した。", change: "", createdAt: "" };
  adoptInSeries(a, 0, (s) => void adoptDraft(s, c.id));
  // 採用の後に、経緯が作り直されて両方に付いた
  a.cast![0].history.push({ episodeId: "e3", text: "新しい経緯" });
  a.shared!.items![0].history = [{ episodeId: "e3", text: "新しい経緯" }];
  revertInSeries(a, 0, c.id);
  assert.deepEqual(a.cast![0].history, []);
  assert.deepEqual(a.shared!.items![0].history, [{ episodeId: "e3", text: "鍋に名前を付けた" }]);
  // id のない以前の控えは、同じ名前のうち最初の設定にだけ付ける
  restoreHistory(a, "e3", [{ name: "サイゼ", text: "以前の控え" }]);
  assert.deepEqual(a.cast![0].history, [{ episodeId: "e3", text: "以前の控え" }]);
  assert.deepEqual(a.shared!.items![0].history, []);
});

test("確認できなかったところが残っていれば、部分修正を当てる前に確かめてもらう", () => {
  const base = { source: SOURCE, checkedAt: "", items: [{ quote: "q", replacement: "r", scene: 1, problem: "p", auto: true }], rewrite: false, reason: "" };
  const unit = (si: number) => `${si + 1}回目`;
  assert.equal(partialWarning(base, unit), "", "すべて確認できていれば、そのまま当てる");
  const w = partialWarning({ ...base, failed: { scenes: [0, 2], outline: false } }, unit);
  assert.ok(w.includes("確認できなかったところがあります(1回目、3回目)"));
  assert.match(partialWarning({ ...base, failed: { scenes: [], outline: true } }, unit), /あらすじ・構成・設定資料/);
});

// ---------------------------------------------------------------- 話を作り直したとき(ガチャからやり直す・構成から作り直す)

/** 3話を直して採用し、4話の確認で「書き直す」を選んだ(まだ採用していない)ところまで進めた連載 */
function correctedSeries() {
  const ep3 = episode("e3", 2, "旅立ち", "旅立つ。", EP3);
  const ep4 = episode("e4", 3, "峠", "峠を越える。", EP4);
  const ep5 = episode("e5", 4, "港", "港に着く。", ["港は静かだった。", "船が出た。"]);
  const a = {
    version: 1,
    kind: "anthology",
    id: "a",
    createdAt: "",
    updatedAt: "",
    title: "",
    keywords: [],
    note: "",
    author: "",
    plan: { scenes: 2, charsPerScene: 60 },
    episodes: [ep3, ep4, ep5],
    format: "kakuyomu",
  } as Anthology;
  const fixed = addCorrection(ep3, { note: "サイゼは同行しない", quote: SAIZE_JOINS, scene: 1 });
  fixed.draft = { mode: "partial", body: EP3.join("\n\n").replace(SAIZE_JOINS, "サイゼは村に残り、レオンを見送った。"), change: "サイゼは村に残った", createdAt: "" };
  adoptInSeries(a, 0, (s) => void adoptDraft(s, fixed.id));
  // 採用していない指摘・取り消した指摘も残っている
  addCorrection(ep3, { note: "まだ直していない指摘", quote: "" }).draft = { mode: "episode", body: "案", change: "", createdAt: "" };
  addCorrection(ep3, { note: "取り消した指摘", quote: "" }).state = "cancelled";
  const source = impactSourceOf(ep3, fixed);
  ep4.impact = {
    source,
    checkedAt: "",
    items: [{ quote: "サイゼが指先に火を灯し", problem: "同行していない", replacement: "", scene: 0, auto: false }],
    rewrite: true,
    reason: "",
  };
  const rewrite = impactRewriteCorrection(ep4)!;
  ep5.impact = { source, checkedAt: "", items: [], rewrite: false, reason: "" };
  return { a, ep3, ep4, ep5, fixed, rewrite };
}

test("ガチャからやり直すと、その話の指摘・修正案・確認の結果と、それをもとにした後の話の確認の結果が残らない", () => {
  const { a, fixed, rewrite } = correctedSeries();
  // 3話にも、さらに前の話の修正による確認の結果が付いていた
  a.episodes[0].impact = { source: { episodeId: "e2", correctionId: "x", title: "前", change: "" }, checkedAt: "", items: [], rewrite: false, reason: "" };
  assert.equal(impactIsStale(a, a.episodes[1].impact!), false);

  // AnthologyDetail の「ガチャからやり直す」と同じ書き換え
  resetEpisode(a.episodes[0], true);
  settleImpacts(a);

  const [ep3, ep4, ep5] = a.episodes;
  assert.equal(ep3.corrections, undefined);
  assert.equal(ep3.impact, undefined);
  assert.equal(ep3.chapters.length, 0);
  // 3話の修正をもとにした確認の結果は片付け、そこから始めた書き直しの指摘(採用前)は取り消す
  assert.equal(ep4.impact, undefined);
  assert.equal(ep5.impact, undefined);
  assert.equal(ep4.corrections!.find((c) => c.id === rewrite)!.state, "cancelled");
  assert.equal(ep4.corrections!.find((c) => c.id === rewrite)!.draft, undefined);
  // 作り直す前の内容は、本文と一緒に「1つ前」に残り、入れ替えれば戻せる(その本文に対する「この修正の前に戻す」も使える)
  assert.equal(ep3.previous?.corrections?.length, 3);
  swapStory(ep3);
  assert.match(ep3.chapters[0].body, /サイゼは村に残り/);
  assert.equal(findApplied(ep3)?.id, fixed.id);
  assert.ok(revertCorrection(ep3, fixed.id));
  assert.equal(ep3.chapters[0].body, EP3.join("\n\n"));
});

const findApplied = (s: Story) => s.corrections?.find((c) => c.state === "applied");

test("後の話の修正のもとになった修正を元に戻すと、その確認の結果はもう当てはまらないものとして片付ける", () => {
  const { a, fixed } = correctedSeries();
  revertInSeries(a, 0, fixed.id);
  assert.equal(impactIsStale(a, a.episodes[1].impact!), true);
  settleImpacts(a);
  assert.equal(a.episodes[1].impact, undefined);
  assert.equal(a.episodes[2].impact, undefined);
  // 戻した話の指摘の履歴は、今の本文に対するものなので残す
  assert.equal(a.episodes[0].corrections!.find((c) => c.id === fixed.id)!.state, "reverted");
});

test("この話以降を作り直す(構成から)と、作り直した話すべての指摘と確認の結果が残らない", () => {
  const { a } = correctedSeries();
  a.episodes.forEach((e) => resetEpisode(e, false));
  settleImpacts(a);
  for (const e of a.episodes) {
    assert.equal(e.corrections, undefined);
    assert.equal(e.impact, undefined);
  }
});

test("構成を作り直す(本文を丸ごと作り直す)と、その話の指摘と確認の結果が残らない", async () => {
  const { a } = correctedSeries();
  commonReplies();
  on("章構成を設計", () => ({ chapters: [{ title: "旅立ち", plan: "ひとりで旅立つ", beats: ["支度", "出発"] }] }));
  const ctx = ctxOf(a.episodes[0]);
  await runTask(ctx, { kind: "outline" });
  const ep3 = ctx.get();
  assert.equal(ep3.corrections, undefined);
  assert.equal(ep3.impact, undefined);
  assert.equal(ep3.chapters[0].body, "");
  assert.equal(ep3.previous?.corrections?.length, 3);
  // 連載に戻すと、3話の修正をもとにした後の話の確認の結果も片付く(アプリでは作業の後に行う)
  a.episodes[0] = ep3;
  settleImpacts(a);
  assert.equal(a.episodes[1].impact, undefined);
});
