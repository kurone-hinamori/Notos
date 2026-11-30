import type { ReactNode } from "react";
import type { Concept, Settings, SharedContext } from "../types";
import { pullConcept } from "../lib/pipeline";
import type { ShortSpec } from "../lib/prompts";
import { parseLines } from "../lib/text";
import { parseForbidden } from "../lib/prompts";

/** 前後の空白を除き、空欄と重複を取り除く。 */
export function cleanKeywords(list: string[]): string[] {
  return [...new Set(list.map((k) => k.trim()).filter(Boolean))];
}

export interface Pull {
  concept: Concept;
  keywords: string[];
  note: string;
  /** 使ってほしいセリフ */
  lines: string[];
  /** 禁止事項(この話で書かないこと。入力のまま) */
  forbidden?: string;
  /** 複製元・やり直し前の案 */
  origin?: boolean;
}

/**
 * ガチャ画面の状態。画面を切り替えても引いた案やガチャの結果が失われないよう、
 * 状態は呼び出し側が保持する。
 */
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
  pulls: Pull[];
  index: number;
  busy: boolean;
  error: string;
  abort?: AbortController;
}

export function initialGacha(
  keywords: string[],
  note: string,
  origin?: Concept,
  more: { title?: string; lines?: string[]; forbidden?: string } = {},
): GachaState {
  const lines = more.lines ?? [];
  return {
    keywords: [...keywords],
    title: more.title ?? "",
    lines: lines.join("\n"),
    forbidden: more.forbidden ?? "",
    draft: "",
    note,
    pulls: origin ? [{ concept: origin, keywords: [...keywords], note, lines, forbidden: more.forbidden, origin: true }] : [],
    index: 0,
    busy: false,
    error: "",
  };
}

const splitWords = (text: string) => text.split(/[,、，\s]+/);

export function ConceptGacha(props: {
  settings: Settings;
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
  const { state: st, update } = props;

  const addKeywords = (text: string) =>
    update((s) => ({ ...s, keywords: cleanKeywords([...s.keywords, ...splitWords(text)]), draft: "" }));

  const pull = async () => {
    const kws = cleanKeywords([...st.keywords, ...splitWords(st.draft)]);
    if (!kws.length && !st.title.trim() && !props.shared?.characters.length) {
      update((s) => ({ ...s, error: "キーワードかタイトルを入力してください" }));
      return;
    }
    const abort = new AbortController();
    const note = st.note;
    const lines = parseLines(st.lines);
    const forbidden = st.forbidden;
    update((s) => ({ ...s, keywords: kws, draft: "", error: "", busy: true, abort }));
    try {
      const avoid = [...st.pulls.slice(0, 8).map((p) => p.concept.title), ...(props.avoidTitles ?? [])];
      const concept = await pullConcept(
        props.settings,
        { keywords: kws, note, avoidTitles: avoid, short: props.short, title: st.title, shared: props.shared, lines, forbidden: parseForbidden(forbidden), genre: props.genre },
        abort.signal,
      );
      if (!concept.title || !concept.synopsis) throw new Error("うまく生成できませんでした。もう一度引いてください。");
      update((s) => ({ ...s, busy: false, abort: undefined, pulls: [{ concept, keywords: kws, note, lines, forbidden }, ...s.pulls], index: 0 }));
    } catch (e) {
      const message = abort.signal.aborted ? "" : e instanceof Error ? e.message : String(e);
      update((s) => ({ ...s, busy: false, abort: undefined, error: message }));
    }
  };

  const current = st.pulls[st.index];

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
          <button className="primary big" disabled={st.busy} onClick={() => void pull()}>
            {st.busy ? "考え中…" : st.pulls.length ? "🎲 もう一度ガチャを引く" : "🎲 ガチャを引く"}
          </button>
          {st.busy && <button onClick={() => st.abort?.abort()}>中止</button>}
        </div>
        {st.error && <p className="error">{st.error}</p>}
        {st.pulls.length > 1 && (
          <>
            <h4>これまでの案</h4>
            <ul className="history">
              {st.pulls.map((p, i) => (
                <li key={i}>
                  <button className={i === st.index ? "active" : ""} onClick={() => update((s) => ({ ...s, index: i }))}>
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
        {st.busy && (
          <div className="gacha-waiting">
            <div className="spinner" aria-hidden="true" />
            <p>新しい案を考えています…</p>
            <small className="muted">モデルによっては1〜2分かかります。前の案は左の「これまでの案」から見直せます。</small>
          </div>
        )}
        {!st.busy && !current && <p className="muted">ここにタイトル・あらすじ・登場人物の案が表示されます。気に入るまで何度でもガチャを引けます。</p>}
        {!st.busy && current && (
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
