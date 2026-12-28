import { useEffect, useState, type ReactNode } from "react";
import type { RubyRule, SpeechBracket, Story } from "../types";
import { SPEECH_BRACKETS } from "../types";
import { countChars, hasLine, lineBracketOk, linePos, parseLines } from "../lib/text";
import { swapStory } from "../lib/previous";
import { parseForbidden } from "../lib/prompts";
import { parseRules } from "../lib/rules";

/** 使われているセリフが、入力された順番(上から順)に本文に出てくるかを調べる */
function outOfOrder(chapters: Story["chapters"], lines: string[]): boolean {
  const pos = lines
    .map((l) => {
      const ci = chapters.findIndex((c) => hasLine(c.body, l));
      return ci < 0 ? null : [ci, linePos(chapters[ci].body, l)];
    })
    .filter((x): x is number[] => x !== null);
  return pos.some((p, i) => i > 0 && (p[0] < pos[i - 1][0] || (p[0] === pos[i - 1][0] && p[1] < pos[i - 1][1])));
}

/**
 * 「使ってほしいセリフ」の入力欄(1行に1つ)。
 * story を渡すと、各セリフが本文で使われているかも表示する。
 */
export function LinesField(props: { lines: string[]; onChange: (lines: string[]) => void; story?: Story; label?: string }) {
  // 入力途中の空行を保つため、入力欄の文字列はここで持つ
  const [text, setText] = useState(() => props.lines.join("\n"));
  const lines = parseLines(text);
  const chapters = props.story?.chapters ?? [];
  const written = chapters.some((c) => c.body.trim());
  return (
    <label className="field">
      <span>{props.label ?? "使ってほしいセリフ(1行に1つ。本文で必ずそのまま、上から順番に使います)"}</span>
      <textarea
        rows={3}
        value={text}
        placeholder={"例:「それでも、私は行くよ」\n例:レン「約束は、破るためにあるんじゃない」\n例:『聞こえるか、人の子よ』\n例:【草】"}
        onChange={(e) => {
          setText(e.target.value);
          props.onChange(parseLines(e.target.value));
        }}
      />
      {written && lines.length > 0 && outOfOrder(chapters, lines) && (
        <p className="error small-text">本文の中で、セリフの順番が入力の順番と違っています。</p>
      )}
      {written && lines.length > 0 && (
        <ul className="line-status">
          {lines.map((l) => {
            const at = chapters.findIndex((c) => hasLine(c.body, l));
            // 指定した括弧(『』【】など)と違う括弧で書かれている場合
            const wrong = at >= 0 && lineBracketOk(chapters[at].body, l) === false;
            return (
              <li key={l} className={at >= 0 && !wrong ? "ok" : ""}>
                {at >= 0 ? `✔ ${chapters.length > 1 ? `第${at + 1}章で使用` : "使用済み"}${wrong ? "(括弧の種類が違います)" : ""}` : "― 未使用"}:{l}
              </li>
            );
          })}
        </ul>
      )}
      <small className="muted">
        括弧は「」(会話)・『』(念話・人ならざる存在の声など)・【】(配信のコメント・システムメッセージなど)が使え、指定した括弧のまま本文に入れます。
        話者を決めたい場合は、名前を前に付けて <code>レン「…」</code> と書きます(全体をさらに括弧で囲む必要はありません)。
        どの場面で使うかは構成の作成時に決まり、書いた後に本文へ入っているかを確認します。句読点や記号の違いは同じセリフとみなします。
      </small>
    </label>
  );
}

export function Field(props: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  rows?: number;
  placeholder?: string;
  disabled?: boolean;
}) {
  const { label, value, onChange, rows, placeholder, disabled } = props;
  return (
    <label className="field">
      <span>{label}</span>
      {rows ? (
        <textarea value={value} rows={rows} placeholder={placeholder} disabled={disabled} onChange={(e) => onChange(e.target.value)} />
      ) : (
        <input value={value} placeholder={placeholder} disabled={disabled} onChange={(e) => onChange(e.target.value)} />
      )}
    </label>
  );
}

const FORBIDDEN_NOTE = {
  この話: "ガチャのあらすじ、設定資料と場面構成の作成、この話の本文の執筆(再生成を含む)で、厳守の決まりとして渡します。ほかの話には効きません(全話に共通する決まりは「連載の情報」タブの「物語全体での決まり事」に書けます)。",
  この物語: "設定資料と章構成の作成、すべての章の本文の執筆(再生成を含む)で、厳守の決まりとして渡します。",
  この章: "この章の本文を書くとき(再生成を含む)だけ、厳守の決まりとして渡します。ほかの章には効きません。",
} as const;

/**
 * 禁止事項(その話・物語・章で書かないこと)の入力欄。1行に1つ、または読点で区切る。
 * scope は効く範囲の呼び方。
 */
export function ForbiddenField(props: { scope: keyof typeof FORBIDDEN_NOTE; value: string | undefined; onChange: (v: string | undefined) => void; disabled?: boolean }) {
  const { scope } = props;
  const items = parseForbidden(props.value);
  return (
    <label className="field">
      <span>禁止事項({scope}で書かないこと。1行に1つ、または「、」で区切る)</span>
      <textarea
        rows={2}
        value={props.value ?? ""}
        disabled={props.disabled}
        placeholder={"例:料理\n例:主人公が正体を明かす、魔法を使う"}
        onChange={(e) => props.onChange(e.target.value.trim() ? e.target.value : undefined)}
      />
      <small className="muted">
        {items.length ? `${items.length}件:${items.join(" / ")}。` : ""}
        {FORBIDDEN_NOTE[scope]}
        禁止するのは行為です。「唐辛子の使用」なら唐辛子を使うことだけを禁じ、在庫を確かめるなど使わない形で触れる文はそのまま残します。校閲でも、禁じた行為が書かれていないかを点検し、禁じた行為を書き込む修正はしません。
      </small>
    </label>
  );
}

/** 物語全体での決まり事(全話に共通する「〜すること」「〜しないこと」)の入力欄。1行に1つ */
export function StoryRulesField(props: { value: string | undefined; onChange: (v: string | undefined) => void }) {
  const items = parseRules(props.value);
  return (
    <label className="field">
      <span>全話で守る決まり事(1行に1つ。「〜すること」「〜しないこと」のどちらも書けます)</span>
      <textarea
        rows={4}
        value={props.value ?? ""}
        placeholder={"例:村人Aや村人Bではなく、モブにも名前を付けること\n例:魔法の名前はカタカナで書くこと\n例:現代の商品名を出さないこと"}
        onChange={(e) => props.onChange(e.target.value.trim() ? e.target.value : undefined)}
      />
      <small className="muted">
        {items.length ? `${items.length}件の決まり事があります。` : ""}
        ガチャ・おまかせのあらすじ、設定資料、場面構成、本文の執筆と書き直しで、厳守の決まりとして渡します。校閲では反している箇所を「要確認」の指摘に挙げ、修正案は自動では当てません。
        書き終えた話には、校閲し直すか書き直すまで反映されません。1つの話だけで書かないことは、その話の「禁止事項」に書いてください(食い違うときは禁止事項を優先します)。
      </small>
    </label>
  );
}

/** 作り直す前の話(物語)に戻すための案内 */
export function PreviousStory(props: { story: Story; running: boolean; mutate: (m: (s: Story) => void) => void }) {
  const prev = props.story.previous;
  if (!prev) return null;
  const chars = countChars(prev.chapters.map((c) => c.body).join(""));
  return (
    <div className="notice">
      <span className="grow">
        作り直す前の内容があります(「{prev.title || "無題"}」{chars.toLocaleString()}字)。
      </span>
      <button
        className="small"
        disabled={props.running}
        title="あらすじ・設定資料・構成・本文を、作り直す前の内容と入れ替えます。もう一度押すと、今の内容に戻ります"
        onClick={() => props.mutate(swapStory)}
      >
        1つ前と入れ替える
      </button>
    </div>
  );
}

export function Section(props: { title: string; actions?: ReactNode; children: ReactNode; id?: string }) {
  return (
    <section className="card" id={props.id}>
      <header className="card-head">
        <h3>{props.title}</h3>
        <div className="row">{props.actions}</div>
      </header>
      {props.children}
    </section>
  );
}

export function StatusBadge({ status }: { status: "concept" | "producing" | "done" }) {
  const label = { concept: "企画", producing: "執筆中", done: "完成" }[status];
  return <span className={`badge badge-${status}`}>{label}</span>;
}

export function formatDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString("ja-JP", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

/** 特殊なルビの編集 */
export function RubyRulesEditor({ rules, onChange }: { rules: RubyRule[]; onChange: (v: RubyRule[]) => void }) {
  const set = (i: number, patch: Partial<RubyRule>) => onChange(rules.map((r, k) => (k === i ? { ...r, ...patch } : r)));
  return (
    <div className="stack">
      <p className="muted small-text">
        登場人物の読みに加えて、ここの語にも各話の初出でルビを付けます。カクヨム用の本文とEPUBに反映され、保存している本文は変わりません。
        読みを空にした語には、登場人物の読みがあってもルビを付けません。
      </p>
      {rules.map((r, i) => (
        <div key={i} className="row wrap">
          <input className="grow" value={r.word} placeholder="語(例:紅蓮の炎)" onChange={(e) => set(i, { word: e.target.value })} />
          <input className="grow" value={r.ruby} placeholder="読み(例:ヘルフレイム)" onChange={(e) => set(i, { ruby: e.target.value })} />
          <button className="small danger" onClick={() => onChange(rules.filter((_, k) => k !== i))}>
            削除
          </button>
        </div>
      ))}
      <div className="row">
        <button className="small" onClick={() => onChange([...rules, { word: "", ruby: "" }])}>
          ＋ ルビを追加
        </button>
      </div>
    </div>
  );
}

/** セリフの括弧の選択 */
export function BracketSelect(props: { value: SpeechBracket | undefined; onChange: (v: SpeechBracket) => void }) {
  return (
    <label className="row">
      <span className="muted small-text">セリフの括弧</span>
      <select style={{ width: "auto" }} value={props.value ?? "「」"} onChange={(e) => props.onChange(e.target.value as SpeechBracket)}>
        {SPEECH_BRACKETS.map((b) => (
          <option key={b} value={b}>
            {b === "「」" ? "「」(ふつうの会話)" : b === "『』" ? "『』(念話・人ならざる存在の声など)" : "【】(機械音声・システム・コメントなど)"}
          </option>
        ))}
      </select>
    </label>
  );
}

/** 長い画面(連載の情報・表紙と挿絵)の左に置く、各項目へ移動するメニュー。いま見ている項目を強調する */
export function SectionMenu({ sections }: { sections: [string, string][] }) {
  const [current, setCurrent] = useState(sections[0]?.[0] ?? "");
  useEffect(() => {
    const main = document.querySelector(".main");
    if (!main) return;
    const onScroll = () => {
      // 上端(固定表示のタブの下)を過ぎた最後の項目を、いま見ている項目とする
      const top = main.getBoundingClientRect().top + 80;
      let hit = sections[0]?.[0] ?? "";
      for (const [id] of sections) {
        const el = document.getElementById(id);
        if (el && el.getBoundingClientRect().top <= top) hit = id;
      }
      // 一番下までスクロールしたら、最後の項目にする
      if (main.scrollTop + main.clientHeight >= main.scrollHeight - 4) hit = sections[sections.length - 1]?.[0] ?? hit;
      setCurrent(hit);
    };
    onScroll();
    main.addEventListener("scroll", onScroll, { passive: true });
    return () => main.removeEventListener("scroll", onScroll);
  }, [sections.map(([id]) => id).join()]);
  return (
    <nav className="section-menu">
      {sections.map(([id, label]) => (
        <button
          key={id}
          className={current === id ? "active" : ""}
          onClick={() => document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" })}
        >
          {label}
        </button>
      ))}
    </nav>
  );
}
