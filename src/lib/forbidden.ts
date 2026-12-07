// 禁止事項(その話・章で書かないこと)の解釈と、本文との照合の手がかり。
// 禁止事項は「行為・出来事」を禁じるもので、項目に出てくる物そのものを物語から消すものではない。
// たとえば「唐辛子の使用」は唐辛子を使うことを禁じるだけで、在庫を確かめるなど使わない形で唐辛子に触れるのはよい。
// ここで取り出す語は、モデルに判定させる箇所を選ぶ手がかりとしてだけ使い、語が出てくるだけで違反とはしない。
// (外部に依存しないので、tests/ から node で直接テストできる)

/** 禁止事項の入力(1行に1つ、または読点で区切る)を項目に分ける */
export function parseForbidden(text: string | undefined): string[] {
  const items = (text ?? "")
    .split(/[\n、,，;；]/)
    .map((t) => t.replace(/^[\s　]*(?:[-・*●■]|\d+[.)．])?[\s　]*/, "").replace(/[。.\s　]+$/, "").trim())
    .filter(Boolean);
  return [...new Set(items)];
}

/**
 * 項目が禁じている行為の種類。
 * use: 使うこと(「唐辛子の使用」)、appear: 登場させること、write: 描写・言及すること、
 * thing: 物や事柄の名前だけ(「唐辛子」「唐辛子(禁止)」)、act: 文の形の行為・出来事(「主人公が死ぬ」)
 */
export type ForbiddenKind = "use" | "appear" | "write" | "thing" | "act";

export interface ForbiddenTerm {
  /** 入力された項目そのまま */
  item: string;
  /** 照合の手がかりにする語(act のときは空文字) */
  term: string;
  kind: ForbiddenKind;
}

const TAILS: { kind: Exclude<ForbiddenKind, "act">; re: RegExp }[] = [
  { kind: "use", re: /(?:を|の|は|に)?(?:使用|使う|使わない|使うこと|使わせる|入れる|入れない|入れること|加える|加えない|加えること)$/ },
  { kind: "appear", re: /(?:を|の|が|は)?(?:登場|登場させる|出す|出さない|出てくる)$/ },
  { kind: "write", re: /(?:を|の|は|に)?(?:描写|描く|書く|言及|触れる)$/ },
  { kind: "thing", re: /(?:の|は)?(?:禁止|厳禁|不可|NG|なし|無し)$/ },
];

/** 末尾の括弧書き(「(禁止)」「(料理に)」など)。中身は補足として扱う */
const TRAILING_NOTE = /[\s　]*[(（[［]([^()（）[\]［］]*)[)）\]］]$/;

const NOUN_LIKE = /^[\p{Script=Han}\p{Script=Katakana}ー・々A-Za-zＡ-Ｚａ-ｚ0-9０-９]+$/u;
const QUOTED_WORD = /^[\p{Script=Hiragana}\p{Script=Han}\p{Script=Katakana}ー・々A-Za-z0-9]+$/u;

/**
 * 禁止事項の項目から、手がかりにする語と、禁じている行為の種類を取り出す(「唐辛子の使用」→ 唐辛子 / use)。
 * 誤検知を避けるため、語は漢字・カタカナ・英数字だけの2字以上(「」で囲めばひらがなも可)に限る。
 * 「主人公が死ぬ」のような文の形の項目は、語を取り出さずに act とする。
 */
export function analyzeForbidden(item: string): ForbiddenTerm {
  let rest = item.trim();
  let note = "";
  for (let k = 0; k < 2; k++) {
    const m = TRAILING_NOTE.exec(rest);
    if (!m) break;
    note = `${m[1]}${note}`;
    rest = rest.slice(0, m.index).trim();
  }
  const quoted = /^[「『](.+?)[」』](.*)$/.exec(rest);
  let term = quoted ? quoted[1].trim() : rest;
  let tail = quoted ? quoted[2].trim() : "";
  let kind: ForbiddenKind | undefined;
  // 「唐辛子の使用は禁止」のように重なった言い方もあるので、末尾を何度か外す
  for (let k = 0; k < 3; k++) {
    const target = quoted ? tail : term;
    const hit = TAILS.find((t) => t.re.test(target) && target.replace(t.re, "") !== target);
    if (!hit) break;
    const cut = target.replace(hit.re, "");
    if (quoted) tail = cut;
    else term = cut;
    // より具体的な種類(使う・登場・描写)を優先し、「禁止」などは種類を決めない
    if (!kind || kind === "thing") kind = hit.kind;
  }
  if (!kind && /(?:使用|使う|入れる|加える)/.test(note)) kind = "use";
  const ok = term.length >= 2 && !/[\s　]/.test(term) && (quoted ? QUOTED_WORD.test(term) && !tail : NOUN_LIKE.test(term));
  if (!ok) return { item, term: "", kind: "act" };
  return { item, term, kind: kind ?? "thing" };
}

/** 項目ごとの解釈(手がかりの語が取り出せるものは、語が重ならないようにする) */
export function forbiddenTerms(items: string[]): ForbiddenTerm[] {
  const out: ForbiddenTerm[] = [];
  for (const item of items) {
    const a = analyzeForbidden(item);
    if (a.term && out.some((x) => x.term === a.term)) continue;
    out.push(a);
  }
  return out;
}

/** 手がかりの語があるものだけ */
export const termsOf = (items: string[]) => forbiddenTerms(items).filter((t) => t.term);

/** 本文に、語が何回出てくるか */
export function countTerm(text: string, term: string): number {
  return term ? text.split(term).length - 1 : 0;
}

/** 1項目の意味の説明(プロンプトに添える) */
export function explainItem(t: ForbiddenTerm): string {
  const w = `「${t.term}」`;
  switch (t.kind) {
    case "use":
      return `${w}を使うこと(料理や作業に入れる・加える、材料や道具として用いる)を書かない。${w}が置いてある、在庫を確かめる、名前が出る、使わないと決めるなど、使わない形で${w}に触れるのは禁止ではない。`;
    case "appear":
      return `${w}を物語に登場させない。${w}が場面に出てくること自体を避ける。`;
    case "write":
      return `${w}を描写しない、話題にしない。${w}に触れること自体を避ける。`;
    case "thing":
      return `${w}を使う・行う・起こすことを書かない。物語の中に${w}が存在すること、使わない形で触れることは禁止ではない。`;
    case "act":
      return "書かれたとおりの行為・出来事を、登場人物にさせない、起こさない。";
  }
}

/** 禁止事項の箇条書きと、その意味の説明。プロンプトで項目の原文だけを渡さないために使う */
export function explainForbidden(items: string[]): string {
  const list = forbiddenTerms(items);
  if (!list.length) return "";
  return `${list.map((t) => `- 「${t.item}」:${explainItem(t)}`).join("\n")}
- 禁止事項は、登場人物にさせない行為・起こさない出来事を決めたもの。項目に出てくる物そのものを物語から消すという意味ではない(「登場」「描写」「言及」を禁じた項目は除く)。禁じた行為に当たらない形で触れている箇所は正しい本文なので、消したり言い換えたりしない。`;
}

export interface TermSentence {
  /** 語を含む文(本文のまま) */
  text: string;
  /** 本文の中の位置 */
  start: number;
  /** 前後の文(判定の参考) */
  before: string;
  after: string;
}

/** 本文を文に分ける(閉じ括弧は文に含める)。位置も返す */
export function splitSentences(text: string): { text: string; start: number }[] {
  const out: { text: string; start: number }[] = [];
  const re = /[^。！？!?\n]+(?:[。！？!?]+[」』）)】]*)?|[。！？!?]+[」』）)】]*/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m[0].trim()) out.push({ text: m[0], start: m.index });
  }
  return out;
}

/** 手がかりの語を含む文と、その前後の文 */
export function termSentences(text: string, terms: string[]): TermSentence[] {
  const words = terms.filter(Boolean);
  if (!words.length) return [];
  const s = splitSentences(text);
  return s
    .map((x, i) => ({ x, i }))
    .filter(({ x }) => words.some((w) => x.text.includes(w)))
    .map(({ x, i }) => ({ text: x.text, start: x.start, before: s[i - 1]?.text ?? "", after: s[i + 1]?.text ?? "" }));
}

/** 2つの範囲が重なるか */
export const overlaps = (a: { start: number; end: number }, b: { start: number; end: number }) => a.start < b.end && b.start < a.end;
