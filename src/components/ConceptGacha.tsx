import { useEffect, useState, type ReactNode } from "react";
import type { SharedContext } from "../types";
import type { GachaControl, Pull } from "../hooks";
import type { ShortSpec } from "../lib/prompts";
import { parseLines } from "../lib/text";
import { parseForbidden } from "../lib/prompts";

/** 前後の空白を除き、空欄と重複を取り除く。 */
export function cleanKeywords(list: string[]): string[] {
  return [...new Set(list.map((k) => k.trim()).filter(Boolean))];
}

/** ガチャ画面の入力。画面を切り替えても失われないよう、呼び出し側が保持する(引いた案は GachaControl が持つ) */
export interface GachaState {
  keywords: string[];
  /** 手入力したタイトル(空ならガチャで考える) */
  title: string;
  /** 使ってほしいセリフ(1行に1つ) */
  lines: string;
  /** 禁止事項(この話で書かないこと。1行に1つ、または読点で区切る) */
  forbidden: string;
  draft: string;
  note: string;
}

export function initialGacha(
  keywords: string[],
  note: string,
  more: { title?: string; lines?: string[]; forbidden?: string } = {},
): GachaState {
  return {
    keywords: [...keywords],
    title: more.title ?? "",
    lines: (more.lines ?? []).join("\n"),
    forbidden: more.forbidden ?? "",
    draft: "",
    note,
  };
}

const splitWords = (text: string) => text.split(/[,、，\s]+/);

export function ConceptGacha(props: {
  /** 話の id */
  id: string;
  control: GachaControl;
  state: GachaState;
  update: (fn: (s: GachaState) => GachaState) => void;
  /** 短編として考える場合の目標文字数 */
  short?: ShortSpec;
  /** 内容が被らないようにする既存の案のタイトル */
  avoidTitles?: string[];
  /** 短編集から渡す共有情報(共通の登場人物など) */
  shared?: SharedContext;
  /** ジャンルが決まっている場合(短編集の共通のジャンル) */
  genre?: string;
  /** キーワード欄の上に表示する追加の入力(出演者の選択など) */
  extra?: ReactNode;
  confirmLabel: string;
  onConfirm: (pull: Pull) => void;
}) {
  const { id, control, state: st, update } = props;
  const { busy, error, pulls } = control.runs[id] ?? { busy: false, error: "", pulls: [] };
  const [index, setIndex] = useState(0);
  const [inputError, setInputError] = useState("");
  // 新しい案が出たら、それを表示する
  useEffect(() => setIndex(0), [id, pulls.length]);

  const addKeywords = (text: string) =>
    update((s) => ({ ...s, keywords: cleanKeywords([...s.keywords, ...splitWords(text)]), draft: "" }));

  const pull = () => {
    const kws = cleanKeywords([...st.keywords, ...splitWords(st.draft)]);
    if (!kws.length && !st.title.trim() && !props.shared?.characters.length) {
      setInputError("キーワードかタイトルを入力してください");
      return;
    }
    setInputError("");
    update((s) => ({ ...s, keywords: kws, draft: "" }));
    const avoid = [...pulls.slice(0, 8).map((p) => p.concept.title), ...(props.avoidTitles ?? [])];
    void control.pull(
      id,
      { keywords: kws, note: st.note, avoidTitles: avoid, short: props.short, title: st.title, shared: props.shared, lines: parseLines(st.lines), forbidden: parseForbidden(st.forbidden), genre: props.genre },
      st.forbidden,
    );
  };

  const current = pulls[Math.min(index, pulls.length - 1)];

  return (
    <div className="two-col">
      <section className="card">
        {props.extra}
        <label className="field">
          <span>タイトル(任意・入力するとこのタイトルで案を考えます)</span>
          <input
            value={st.title}
            placeholder="空欄ならガチャでタイトルも考えます"
            onChange={(e) => {
              const v = e.target.value;
              update((s) => ({ ...s, title: v }));
            }}
          />
        </label>
        <h3>キーワード</h3>
        <p className="muted">
          物語の核にしたい言葉を入力してください(Enter / 読点で追加)。追加したキーワードはクリックして修正でき、修正後にガチャを引き直せます。
        </p>
        <div className="chips">
          {st.keywords.map((k, i) => (
            <span key={i} className="chip">
              <input
                className="chip-input"
                aria-label={`キーワード ${i + 1}`}
                value={k}
                size={Math.max(2, k.length * 2)}
                onChange={(e) => {
                  const v = e.target.value;
                  update((s) => ({ ...s, keywords: s.keywords.map((x, j) => (j === i ? v : x)) }));
                }}
                onBlur={() => update((s) => ({ ...s, keywords: cleanKeywords(s.keywords) }))}
                onKeyDown={(e) => e.key === "Enter" && (e.currentTarget as HTMLInputElement).blur()}
              />
              <button aria-label={`${k}を削除`} onClick={() => update((s) => ({ ...s, keywords: s.keywords.filter((_, j) => j !== i) }))}>
                ×
              </button>
            </span>
          ))}
          <input
            value={st.draft}
            placeholder="例:魔法学園, 幼なじみ, 時間遡行"
            onChange={(e) => {
              const v = e.target.value;
              update((s) => ({ ...s, draft: v }));
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                addKeywords(st.draft);
              }
            }}
            onBlur={() => st.draft.trim() && addKeywords(st.draft)}
          />
        </div>
        <label className="field">
          <span>補足の希望(任意)</span>
          <textarea
            rows={3}
            value={st.note}
            placeholder="例:主人公は女性、切ないが最後は救いのある結末に"
            onChange={(e) => {
              const v = e.target.value;
              update((s) => ({ ...s, note: v }));
            }}
          />
        </label>
        <label className="field">
          <span>使ってほしいセリフ(任意・1行に1つ。本文で必ずそのまま、上から順番に使います)</span>
          <textarea
            rows={3}
            value={st.lines}
            placeholder={"例:「それでも、私は行くよ」\n例:レン「約束は、破るためにあるんじゃない」\n例:『聞こえるか、人の子よ』\n例:【草】"}
            onChange={(e) => {
              const v = e.target.value;
              update((s) => ({ ...s, lines: v }));
            }}
          />
        </label>
        <label className="field">
          <span>禁止事項(任意・この話で書かないこと。1行に1つ、または「、」で区切る)</span>
          <textarea
            rows={2}
            value={st.forbidden}
            placeholder={"例:料理\n例:主人公が正体を明かす、魔法を使う"}
            onChange={(e) => {
              const v = e.target.value;
              update((s) => ({ ...s, forbidden: v }));
            }}
          />
          <small className="muted">あらすじ・場面構成・本文のどれにも入れないよう、厳守の決まりとして渡します。この話だけに効きます(次の話には効きません)。</small>
        </label>
        <div className="row">
          <button className="primary big" disabled={busy} onClick={pull}>
            {busy ? "考え中…" : pulls.length ? "🎲 もう一度ガチャを引く" : "🎲 ガチャを引く"}
          </button>
          {busy && <button onClick={() => control.stop(id)}>中止</button>}
        </div>
        {(inputError || error) && <p className="error">{inputError || error}</p>}
        {pulls.length > 1 && (
          <>
            <h4>これまでの案</h4>
            <ul className="history">
              {pulls.map((p, i) => (
                <li key={i}>
                  <button className={i === index ? "active" : ""} onClick={() => setIndex(i)}>
                    {p.origin && "【元の案】"}
                    {p.concept.title}
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}
      </section>

      <section className="card concept">
        {/* ガチャを引いている間は前回の案を消して、新しい結果が出たことが分かるようにする */}
        {busy && (
          <div className="gacha-waiting">
            <div className="spinner" aria-hidden="true" />
            <p>新しい案を考えています…</p>
            <small className="muted">モデルによっては1〜2分かかります。PC で考えているので、ブラウザーの画面は閉じてもかまいません。前の案は左の「これまでの案」から見直せます。</small>
          </div>
        )}
        {!busy && !current && <p className="muted">ここにタイトル・あらすじ・登場人物の案が表示されます。気に入るまで何度でもガチャを引けます。</p>}
        {!busy && current && (
          <>
            <div className="muted small-text">{current.concept.genre}</div>
            <h2>{current.concept.title}</h2>
            <p className="tagline">{current.concept.tagline}</p>
            <h4>あらすじ</h4>
            <p className="prose">{current.concept.synopsis}</p>
            <h4>登場人物</h4>
            <ul className="chars">
              {current.concept.characters.map((c, i) => (
                <li key={i}>
                  <strong>{c.name}</strong>
                  <span className="tag">{c.role}</span>
                  <p>{c.summary}</p>
                </li>
              ))}
            </ul>
            <div className="row">
              <button className="primary big" onClick={() => props.onConfirm(current)}>
                {props.confirmLabel}
              </button>
            </div>
          </>
        )}
      </section>
    </div>
  );
}
