// 禁止事項の解釈のテスト(npm test)
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  analyzeForbidden,
  changedTermSentences,
  countTerm,
  decideIssue,
  dropsMention,
  explainForbidden,
  forbiddenTerms,
  parseForbidden,
  planJudgement,
  readVerdicts,
  splitSentences,
  termSentences,
  type Verdict,
} from "../src/lib/forbidden.ts";

const pick = (item: string) => {
  const a = analyzeForbidden(item);
  return [a.term, a.kind];
};

test("項目から、手がかりの語と禁じている行為を取り出す", () => {
  assert.deepEqual(pick("唐辛子の使用"), ["唐辛子", "use"]);
  assert.deepEqual(pick("唐辛子を使う"), ["唐辛子", "use"]);
  assert.deepEqual(pick("唐辛子を入れる"), ["唐辛子", "use"]);
  assert.deepEqual(pick("唐辛子の使用は禁止"), ["唐辛子", "use"]);
  assert.deepEqual(pick("ニンニクの登場"), ["ニンニク", "appear"]);
  assert.deepEqual(pick("暴力描写"), ["暴力", "write"]);
  assert.deepEqual(pick("タバスコ禁止"), ["タバスコ", "thing"]);
  assert.deepEqual(pick("恋愛"), ["恋愛", "thing"]);
  assert.deepEqual(pick("「とうがらし」"), ["とうがらし", "thing"]);
  assert.deepEqual(pick("「とうがらし」の使用"), ["とうがらし", "use"]);
});

test("括弧の付いた項目からも語を取り出す", () => {
  assert.deepEqual(pick("唐辛子（禁止）"), ["唐辛子", "thing"]);
  assert.deepEqual(pick("唐辛子(禁止)"), ["唐辛子", "thing"]);
  assert.deepEqual(pick("唐辛子（料理への使用）"), ["唐辛子", "use"]);
  assert.deepEqual(pick("唐辛子の使用（第2話）"), ["唐辛子", "use"]);
});

test("文の形の項目や1字の語は、語で照合しない", () => {
  assert.deepEqual(pick("主人公が死ぬ"), ["", "act"]);
  assert.deepEqual(pick("血"), ["", "act"]);
  assert.deepEqual(pick("登場"), ["", "act"]);
  assert.deepEqual(pick("辛い料理"), ["", "act"]);
});

test("同じ語の項目はまとめる", () => {
  const t = forbiddenTerms(parseForbidden("唐辛子の使用\n唐辛子を使う、主人公が死ぬ"));
  assert.deepEqual(t.map((x) => x.term), ["唐辛子", ""]);
});

test("意味の説明は、物そのものを消さないことを伝える", () => {
  const text = explainForbidden(["唐辛子の使用"]);
  assert.match(text, /「唐辛子の使用」:「唐辛子」を使うこと/);
  assert.match(text, /在庫を確かめる/);
  assert.match(text, /物語から消すという意味ではない/);
  assert.equal(explainForbidden([]), "");
});

test("語を含む文を、前後の文と一緒に取り出す", () => {
  const body = "棚を見ると、唐辛子はまだ十分にあった。\n「今日は使わないよ」と店主は言った。鍋にニンニクを入れる。";
  const s = termSentences(body, ["唐辛子"]);
  assert.equal(s.length, 1);
  assert.equal(s[0].text, "棚を見ると、唐辛子はまだ十分にあった。");
  assert.equal(s[0].after, "「今日は使わないよ」と店主は言った。");
  assert.equal(body.slice(s[0].start, s[0].start + s[0].text.length), s[0].text);
  assert.deepEqual(splitSentences("「辛い！」と叫んだ。").map((x) => x.text), ["「辛い！」", "と叫んだ。"]);
  assert.equal(countTerm(body, "唐辛子"), 1);
  assert.equal(countTerm(body, ""), 0);
});

// ---------------------------------------------------------------- 修正案を当てるかどうか

const ITEMS = ["唐辛子の使用"];
const TERMS = ["唐辛子"];
const STOCK = "棚の奥には、赤い唐辛子の瓶も並んでいる。";
const BODY = `開店前、リオは食材棚を確かめた。${STOCK}
鍋に湯を沸かし、塩を入れる。`;
const OK: Verdict = { state: "ok" };
const BAD: Verdict = { state: "violates", item: "唐辛子の使用", reason: "料理に使っている" };
const UNKNOWN: Verdict = { state: "unknown" };

/** 本文の文の判定と修正案の判定を並べて、指摘ごとの扱いを決める */
const decide = (issue: { quote: string; replacement: string }, sentence: Verdict, replacement?: Verdict) => {
  const plan = planJudgement(BODY, TERMS, [issue]);
  const v = [...plan.sentences.map(() => sentence), ...(plan.replacementAt.has(0) ? [replacement ?? UNKNOWN] : [])];
  return { plan, decision: decideIssue(BODY, TERMS, issue, 0, plan, v) };
};

test("1: 語の回数が変わらない置き換えでも、修正案の文を判定する", () => {
  // 在庫を確かめる文を、料理に使う文に置き換える修正案(唐辛子の回数は1のまま)
  const issue = { quote: STOCK, replacement: "リオは赤い唐辛子を刻み、オイルに加えた。" };
  const { plan, decision } = decide(issue, OK, BAD);
  assert.equal(plan.replacementAt.get(0), plan.sentences.length);
  assert.equal(plan.targets[plan.replacementAt.get(0)!].text, issue.replacement);
  assert.deepEqual(decision, { kind: "breaks", item: "唐辛子の使用" });
  // 行為に当たらないと判定された書き換え(言い回しの修正など)は当ててよい
  assert.deepEqual(decide({ quote: STOCK, replacement: "棚の奥には、赤い唐辛子の瓶が並んでいる。" }, OK, OK).decision, { kind: "free" });
  // 判定できなかった修正案は当てない
  assert.deepEqual(decide(issue, OK, UNKNOWN).decision, { kind: "unsure" });
});

test("2: 行為ではない言及を消す修正案は、理由の文言にかかわらず当てない", () => {
  // 「設定資料の材料と違う」などの理由で、在庫の文から唐辛子を消す
  const issue = { quote: STOCK, replacement: "棚の奥には、オリーブの瓶も並んでいる。" };
  const { plan, decision } = decide(issue, OK);
  assert.equal(plan.replacementAt.has(0), false);
  assert.deepEqual(decision, { kind: "mention" });
  // その文が禁じた行為と判定されていれば、消す修正を当ててよい
  assert.deepEqual(decide(issue, BAD).decision, { kind: "free" });
  // 判定できなかったときは当てない
  assert.deepEqual(decide(issue, UNKNOWN).decision, { kind: "unsure" });
});

test("語に関係しない修正案は、禁止事項の点では妨げない", () => {
  assert.deepEqual(decide({ quote: "塩を入れる。", replacement: "塩をひとつまみ入れる。" }, OK).decision, { kind: "free" });
  const plan = planJudgement(BODY, [], [{ quote: STOCK, replacement: "" }]);
  assert.deepEqual(decideIssue(BODY, [], { quote: STOCK, replacement: "" }, 0, plan, []), { kind: "free" });
});

test("3: 判定結果が欠けている・ずれている・violates がないときは unknown にする", () => {
  assert.deepEqual(readVerdicts(null, 2, ITEMS), [UNKNOWN, UNKNOWN]);
  assert.deepEqual(readVerdicts({ results: "x" }, 1, ITEMS), [UNKNOWN]);
  const v = readVerdicts(
    {
      results: [
        { id: 0, violates: false, item: "", reason: "" },
        { id: 1, item: "唐辛子の使用", reason: "" }, // violates がない
        { id: 5, violates: true, item: "唐辛子の使用", reason: "" }, // 範囲外の id
        { id: 2, violates: true, item: "唐辛子の使用", reason: "刻んで加えた" },
        { id: 3, violates: true, item: "", reason: "" },
        { id: 3, violates: false, item: "", reason: "" }, // 同じ id で食い違う
        { id: "4", violates: true, item: "", reason: "" }, // id が数ではない
      ],
    },
    5,
    ITEMS,
  );
  // id がそろわない結果は、正しく見える分も含めてすべて使わない
  assert.deepEqual(v, [UNKNOWN, UNKNOWN, UNKNOWN, UNKNOWN, UNKNOWN]);
});

test("3: 判定の id が 0 から n-1 まで1回ずつそろわなければ、すべて unknown にする", () => {
  const r = (id: number, violates: boolean) => ({ id, violates, item: violates ? "唐辛子の使用" : "", reason: "" });
  // そろっていれば、そのまま使う
  assert.deepEqual(readVerdicts({ results: [r(1, false), r(0, true)] }, 2, ITEMS), [{ state: "violates", item: "唐辛子の使用", reason: "" }, OK]);
  // 1始まりの id(範囲内に収まる 1 だけが残り、別の文の判定を ok と読んでしまう形)
  assert.deepEqual(readVerdicts({ results: [r(1, true), r(2, false)] }, 2, ITEMS), [UNKNOWN, UNKNOWN]);
  assert.deepEqual(readVerdicts({ results: [r(1, false), r(2, false), r(3, false)] }, 3, ITEMS), [UNKNOWN, UNKNOWN, UNKNOWN]);
  // 抜け・同じ判定の重複・多すぎる
  assert.deepEqual(readVerdicts({ results: [r(0, false)] }, 2, ITEMS), [UNKNOWN, UNKNOWN]);
  assert.deepEqual(readVerdicts({ results: [r(0, false), r(0, false)] }, 2, ITEMS), [UNKNOWN, UNKNOWN]);
  assert.deepEqual(readVerdicts({ results: [r(0, false), r(1, false), r(1, false)] }, 2, ITEMS), [UNKNOWN, UNKNOWN]);
});

test("書き直しの結果は、書き換わった語を含む文だけを判定し、言及が消えたかも分かる", () => {
  const after = BODY.replace(STOCK, "リオは唐辛子を刻んで鍋に入れた。");
  assert.deepEqual(changedTermSentences(BODY, after, TERMS).map((x) => x.text), ["リオは唐辛子を刻んで鍋に入れた。"]);
  assert.deepEqual(changedTermSentences(BODY, BODY.replace("塩を", "塩を少し"), TERMS), []);
  // 新しい文の全文が、直す前の本文の文の一部(部分文字列)になっていても、文として新しければ判定する
  const before2 = "リオは唐辛子を刻まずに入れた鍋を、そっと棚に戻した。";
  const added = "唐辛子を刻まずに入れた";
  assert.ok(before2.includes(added));
  const after2 = `${before2}\n${added}`;
  assert.deepEqual(changedTermSentences(before2, after2, TERMS).map((x) => x.text), [added]);
  // 文が丸ごと同じなら、判定しない(場所が変わっただけの文も同じ)
  assert.deepEqual(changedTermSentences(before2, `開店前。\n${before2}`, TERMS), []);
  assert.equal(dropsMention(BODY, BODY.replace(STOCK, ""), TERMS), true);
  assert.equal(dropsMention(BODY, after, TERMS), false);
});
