// 校閲で「直す所だけ」を受け取り、本文に当てる。
// 本文を丸ごと書き直させないので速く、直す所のない文が変わることもない。
import { keepsLines, locateEdit, strayLatin } from "./correction";
import { cleanProse, lineBracketOk } from "./text";

export type ProofEdit = { quote: string; replacement: string };

/** 誤字などの修正として長さの変化が大きすぎないか(文の書き足し・削除を避ける) */
function sizeOk(quote: string, replacement: string): boolean {
  return Math.abs(replacement.length - quote.length) <= Math.max(8, quote.length * 0.3);
}

/**
 * 修正を上から順に当てる。段落の数は変えない。
 * 当てられない修正(該当箇所が1つに決まらない、長さが大きく変わる、指定のセリフが変わるなど)は skipped に数える。
 * accept は、当てる前と後の本文を見て採用してよいかを決める(禁止事項の判定)。
 */
export async function applyProofEdits(
  original: string,
  edits: Partial<ProofEdit>[],
  lines: string[],
  accept: (before: string, after: string) => Promise<boolean> = async () => true,
): Promise<{ text: string; applied: number; skipped: number }> {
  let text = original;
  let applied = 0;
  let skipped = 0;
  for (const e of edits) {
    const quote = (e.quote ?? "").trim();
    const replacement = cleanProse(e.replacement ?? "");
    // 直す所のない文をそのまま挙げてきたものは、修正として数えない
    if (quote === replacement) continue;
    const at = locateEdit(text, quote);
    const next = at < 0 ? text : text.slice(0, at) + replacement + text.slice(at + quote.length);
    const ok =
      at >= 0 &&
      replacement !== "" &&
      replacement.split("\n").length === quote.split("\n").length &&
      sizeOk(quote, replacement) &&
      !strayLatin(original, replacement) &&
      keepsLines(text, next, lines) &&
      lines.every((l) => lineBracketOk(next, l) !== false || lineBracketOk(text, l) === false) &&
      (await accept(text, next));
    if (!ok) {
      skipped++;
      continue;
    }
    text = next;
    applied++;
  }
  return { text, applied, skipped };
}
