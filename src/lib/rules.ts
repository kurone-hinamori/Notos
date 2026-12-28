// 物語全体での決まり事(全話に共通する「〜すること」「〜しないこと」)の解釈と、プロンプトに入れる文。
// 禁止事項(その話・章で書かない行為)と違い、「モブにも名前を付けること」のような、することの決まりも書ける。
// (外部に依存しないので、tests/ から node で直接テストできる)

/** 決まり事の入力(1行に1つ)を項目に分ける。文で書くものなので、読点では区切らない */
export function parseRules(text: string | undefined): string[] {
  const items = (text ?? "")
    .split("\n")
    .map((t) => t.replace(/^[\s　]*(?:[-・*●■]|[(（][\d０-９]+[)）]|[\d０-９]+[.)．）](?![\d０-９]))?[\s　]*/, "").trim())
    .filter(Boolean);
  return [...new Set(items)];
}

/** 決まり事に番号を付けた一覧(校閲では、この番号でどの決まり事かを答えさせる) */
export const numberedRules = (rules: string[]) => rules.map((r, i) => `${i + 1}. ${r}`).join("\n");

/** 執筆や構成のプロンプトに入れる決まり事。how は、その処理での守り方。決まり事がなければ空文字 */
export function rulesBlock(rules: string[] | undefined, how: string): string {
  if (!rules?.length) return "";
  return `
【物語全体での決まり事(作者が決めた、全話に共通する決まり・厳守)】
${numberedRules(rules)}
- ${how}
- 決まり事は、「新しい固有名詞は必要最小限にする」などの一般的な書き方の指示よりも優先する。
- この話の禁止事項・指定のセリフ・作者の修正の指示と食い違うところだけは、そちらを優先する。
- 当てはまるものがない決まり事のために、無理に人物や出来事を足さない。決まり事の文そのものや、決まり事を守ったという説明は書かない。
`;
}

/** 本文を直す処理(部分修正・以降の話の確認など)で、直した文が決まり事を破らないようにする指示。前に改行を付けて箇条書きに続ける */
export function rulesForFix(rules: string[] | undefined): string {
  if (!rules?.length) return "";
  return `
- 直した文でも、作者が決めた次の「物語全体での決まり事」を守る(決まり事に沿って書かれている箇所を、決まり事を破る形に直さない)。決まり事を守らせるためだけの修正は、ここでは挙げない:
${rules.map((r) => `  ・${r}`).join("\n")}
- 作者の指摘・修正で正しくなった事実・指定のセリフ・禁止事項は、決まり事より優先する。食い違うところだけは、決まり事を守らなくてよい。`;
}

/** 校閲で見つかった、決まり事に反する箇所(モデルの答え) */
export interface RuleFinding {
  quote?: string;
  rule?: number;
  problem?: string;
  violates?: boolean;
  /** 指定のセリフや禁止事項を守るために、決まり事を守れない箇所 */
  conflict?: boolean;
  replacement?: string;
}

/** 引用が本文に見つからなかった指摘に付ける断り */
export const UNLOCATED = "引用が本文と一致しないため、修正案を取り消しました";

/** 決まり事の指摘か(今の決まり事についてのもの) */
export const isRuleIssue = (problem: string, rules: string[]) => rules.some((r) => problem.startsWith(ruleLabel(r)));

const OPEN = "「『【";
const CLOSE = "」』】";
const PAUSE = /[\s　、。,.，．!?！？…‥・―—〜～]/;

/** 本文の start〜end が、同じ行の括弧の中(セリフ)にあるか */
function inDialogue(body: string, start: number, end: number): boolean {
  const reach = (from: number, step: 1 | -1, outer: string, inner: string) => {
    let depth = 0;
    for (let k = from; k >= 0 && k < body.length && body[k] !== "\n"; k += step) {
      if (inner.includes(body[k])) depth++;
      else if (outer.includes(body[k]) && depth-- === 0) return true;
    }
    return false;
  };
  return reach(start - 1, -1, OPEN, CLOSE) && reach(end, 1, CLOSE, OPEN);
}

/** 本文の中で、指定のセリフ(cores は括弧の中の言葉)が話されている範囲。囲んでいる括弧も含める */
function lineSpans(body: string, cores: string[]): [number, number][] {
  const out: [number, number][] = [];
  for (const core of cores.filter(Boolean)) {
    for (let i = body.indexOf(core); i >= 0; i = body.indexOf(core, i + 1)) {
      const end = i + core.length;
      const before = body[i - 1] ?? "\n";
      const after = body[end] ?? "\n";
      const open = OPEN.includes(before);
      const close = CLOSE.includes(after);
      // 地の文や、別のセリフの一部(「昨日、村人Aが来た」の「村人A」)と取り違えないよう、括弧の中にあって、前後で言葉が切れているものだけをみる。
      // 2字以下のセリフは、括弧で囲まれたものだけ
      const alone = [...core].length <= 2 ? open && close : (open || PAUSE.test(before)) && (close || PAUSE.test(after)) && inDialogue(body, i, end);
      if (alone) out.push([i - (open ? 1 : 0), end + (close ? 1 : 0)]);
    }
  }
  return out;
}

/**
 * 本文に出てくる quote のそれぞれ(出てくる順)について、修正案で変わる範囲(修正案がなければ引用の全体)が、
 * 指定のセリフの中に収まっているか。すべて true なら、決まり事に反するのは指定のセリフの中だけなので、指摘しない。
 */
export function quotesInLines(body: string, quote: string, replacement: string, cores: string[]): boolean[] {
  if (!quote) return [];
  let start = 0;
  let end = quote.length;
  if (replacement) {
    while (start < end && quote[start] === replacement[start]) start++;
    let r = replacement.length;
    while (end > start && r > start && quote[end - 1] === replacement[r - 1]) {
      end--;
      r--;
    }
  }
  const spans = lineSpans(body, cores);
  const out: boolean[] = [];
  for (let at = body.indexOf(quote); at >= 0; at = body.indexOf(quote, at + 1)) out.push(spans.some(([a, b]) => at + start >= a && at + end <= b));
  return out;
}

/** セリフの括弧の種類と並びが同じか(決まり事の修正案で、セリフの括弧の決まりを破らないため) */
export const sameBrackets = (a: string, b: string) => a.replace(/[^「」『』【】]/g, "") === b.replace(/[^「」『』【】]/g, "");

/** 指摘の書き出し。どの決まり事への指摘かを示し、無視した指摘を見分けるのにも使う */
export const ruleLabel = (rule: string) => `決まり事「${rule}」:`;

/**
 * モデルの答えのうち、指摘として使えるもの(反すると答えたもので、番号が決まり事の一覧にあるもの)。同じ箇所の重なりは除く。
 * 点検の結果として読めない(issues の一覧がない)ときは null。違反なしと取り違えないため。
 */
export function readRuleFindings(raw: unknown, rules: string[]): { quote: string; rule: string; problem: string; replacement: string; conflict: boolean }[] | null {
  const list = (raw as { issues?: unknown } | null)?.issues;
  if (!Array.isArray(list)) return null;
  const out: { quote: string; rule: string; problem: string; replacement: string; conflict: boolean }[] = [];
  for (const x of list as RuleFinding[]) {
    const quote = typeof x?.quote === "string" ? x.quote.trim() : "";
    const rule = typeof x?.rule === "number" ? rules[x.rule - 1] : undefined;
    if (x?.violates !== true || !quote || !rule || out.some((y) => y.quote === quote && y.rule === rule)) continue;
    out.push({
      quote,
      rule,
      problem: typeof x.problem === "string" ? x.problem.trim() : "",
      replacement: typeof x.replacement === "string" ? x.replacement.trim() : "",
      conflict: x.conflict === true,
    });
  }
  return out;
}
