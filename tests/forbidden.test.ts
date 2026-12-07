// 禁止事項の解釈のテスト(npm test)
import { test } from "node:test";
import assert from "node:assert/strict";
import { analyzeForbidden, countTerm, explainForbidden, forbiddenTerms, parseForbidden, splitSentences, termSentences } from "../src/lib/forbidden.ts";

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
