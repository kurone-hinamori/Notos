import { useState } from "react";
import type { Anthology, Correction, FixDraft, FixMode, ImpactReport, Story } from "../../types";
import { FIX_MODES } from "../../types";
import type { Job } from "../../hooks";
import type { Mutate } from "../StoryDetail";
import { FIX_MODE_LABEL } from "../../lib/prompts";
import {
  addCorrection,
  adoptDraft,
  adoptInSeries,
  impactClean,
  impactFailures,
  impactIsStale,
  settleImpacts,
  partialWarning,
  revertInSeries,
  draftIsStale,
  applyImpactOutline,
  applyImpactPartial,
  impactRewriteCorrection,
  impactSourceOf,
  latestApplied,
  modeOf,
  sceneOf,
} from "../../lib/correction";
import { isUndecided } from "../../lib/storage";
import { countChars, splitScenes } from "../../lib/text";

/** 本文で選んだ範囲 */
export interface Selection {
  text: string;
  scene: number;
  offset?: number;
}

/** 連載の話の本文への指摘で使う、連載全体の窓口 */
export interface CorrectionControl {
  anthology: Anthology;
  /** この話の位置(0始まり) */
  index: number;
  execute: (jobs: Job[]) => void;
  mutateEpisode: (i: number) => Mutate;
  /** 連載全体を書き換える(話の共通の設定の経緯も一緒に控える・戻すため) */
  mutateAnthology: (m: (a: Anthology) => void) => void;
  /** その話の本文を開く */
  onOpen: (i: number) => void;
}

const MODE_HELP: Record<FixMode, string> = {
  partial: "選んだ範囲(範囲がなければ、直す必要のある箇所)だけを置き換えます",
  scene: "1つの場面(連載1回分)を、前後はそのままで書き直します",
  episode: "この話の場面をすべて書き直します",
};

const STATE_LABEL: Record<Correction["state"], string> = { open: "対応中", applied: "採用済み", cancelled: "取り消し", reverted: "元に戻した" };

const time = (iso?: string) => (iso ? new Date(iso).toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "");

/** 後の話のうち、確認できるもの(概要が決まっているもの) */
function laterEpisodes(a: Anthology, index: number): number[] {
  return a.episodes.map((e, k) => ({ e, k })).filter(({ e, k }) => k > index && !isUndecided(e)).map(({ k }) => k);
}

function impactJobs(a: Anthology, index: number, source: ImpactReport["source"]): Job[] {
  return laterEpisodes(a, index).map((k) => ({ episode: k, task: { kind: "impact" as const, source } }));
}

/** 連載の話の本文への指摘。指摘を書き、直し方を選んで修正案を作り、採用したら以降の話への影響を確かめる */
export function CorrectionPanel(props: { story: Story; mutate: Mutate; running: boolean; selection: Selection | null; onClearSelection: () => void; control: CorrectionControl; serial?: boolean }) {
  const { story, mutate, running, selection, control } = props;
  const { index } = control;
  const [note, setNote] = useState("");
  const [whole, setWhole] = useState(false);
  const scenes = splitScenes(story.chapters[0]?.body ?? "");
  const list = [...(story.corrections ?? [])].reverse();
  const unit = props.serial ? "回" : "場面";
  const range = whole ? null : selection;
  const run = (jobs: Job[]) => jobs.length && control.execute(jobs);

  const submit = () => {
    if (!note.trim()) return;
    let id = "";
    mutate((s) => {
      id = addCorrection(s, {
        note: note.trim(),
        quote: range?.text ?? "",
        ...(range ? { scene: range.scene, offset: range.offset } : {}),
      }).id;
    });
    setNote("");
    props.onClearSelection();
    if (id) run([{ episode: index, task: { kind: "fixSuggest", id } }]);
  };

  const last = latestApplied(story);

  return (
    <section className="card stack">
      <div className="card-head">
        <h3>本文への指摘</h3>
        <span className="muted small-text">直したら、後の話との食い違いも確かめられます</span>
      </div>
      {story.impact && <ImpactCard index={index} episode={story} control={control} running={running} here />}
      <div className="stack">
        <div className="field">
          <span>指摘する範囲</span>
          {range ? (
            <div className="row wrap">
              <span className="quote grow">
                {props.serial ? `${range.scene + 1}回目` : `場面${range.scene + 1}`}:「{range.text.length > 120 ? `${range.text.slice(0, 120)}…` : range.text}」
              </span>
              <button className="small" onClick={props.onClearSelection}>
                範囲を外す
              </button>
            </div>
          ) : (
            <span className="muted small-text">
              {whole ? "この話全体への指摘にします。" : "本文の文や段落を選ぶと、その範囲への指摘になります。選ばなければ、この話全体への指摘です。"}
            </span>
          )}
          {selection && (
            <label className="check small-text">
              <input type="checkbox" checked={whole} onChange={(e) => setWhole(e.target.checked)} />
              範囲を使わず、この話全体への指摘にする
            </label>
          )}
        </div>
        <label className="field">
          <span>何が間違いか/どうあるべきか</span>
          <textarea rows={3} value={note} placeholder="例:サイゼはここでレオンに同行しない。村に残って、レオンを見送る。" onChange={(e) => setNote(e.target.value)} />
        </label>
        <div className="row">
          <button className="primary" disabled={running || !note.trim()} onClick={submit}>
            指摘して、直し方を提案してもらう
          </button>
        </div>
      </div>

      {list.length > 0 && (
        <ul className="issues">
          {list.map((c) => (
            <CorrectionItem key={c.id} c={c} story={story} scenes={scenes} unit={unit} running={running} mutate={mutate} control={control} canRevert={c.id === last?.id} run={run} />
          ))}
        </ul>
      )}
    </section>
  );
}

function CorrectionItem(props: {
  c: Correction;
  story: Story;
  scenes: string[];
  unit: string;
  running: boolean;
  mutate: Mutate;
  control: CorrectionControl;
  canRevert: boolean;
  run: (jobs: Job[]) => void;
}) {
  const { c, story, scenes, running, mutate, control } = props;
  const { anthology: a, index } = control;
  const mode = modeOf(c);
  const set = (f: (x: Correction) => void) => mutate((s) => void f(s.corrections!.find((x) => x.id === c.id)!));
  const later = laterEpisodes(a, index);
  const checked = later.filter((k) => a.episodes[k].impact?.source.correctionId === c.id);
  const closed = c.state === "cancelled" || c.state === "reverted";

  const stale = !!c.draft && draftIsStale(story, c.draft);
  const adopt = (check: boolean) => {
    if (stale && !window.confirm("修正案を作った後に、本文が変わっています。採用すると、その後の変更は消えます(採用する前の本文には戻せます)。採用しますか?")) return;
    const source = impactSourceOf(story, c);
    control.mutateAnthology((d) => adoptInSeries(d, index, (s) => void adoptDraft(s, c.id)));
    props.run([{ episode: index, task: { kind: "refresh" } }, ...(check ? impactJobs(a, index, source) : [])]);
  };

  return (
    <li className={closed ? "closed" : c.state === "applied" ? "applied" : ""}>
      <span className="badge">{STATE_LABEL[c.state]}</span>
      <div className="grow stack correction">
        <div>
          <div>{c.note}</div>
          {c.quote && (
            <div className="quote">
              {c.scene !== undefined && `${c.scene + 1}${props.unit === "回" ? "回目" : "場面"}:`}「{c.quote.length > 160 ? `${c.quote.slice(0, 160)}…` : c.quote}」
            </div>
          )}
          <div className="muted small-text">
            {time(c.createdAt)}
            {c.origin && "・前の話の修正にあわせたもの"}
            {c.state === "applied" && `・${FIX_MODE_LABEL[mode]}で採用(${time(c.appliedAt)})`}
          </div>
        </div>

        {c.state === "open" && (
          <>
            <div className="field">
              <span>
                直し方
                {c.suggested ? `(おすすめ:${FIX_MODE_LABEL[c.suggested.mode]}${c.suggested.reason ? `。${c.suggested.reason}` : ""})` : running ? "(提案を待っています)" : ""}
              </span>
              <div className="row wrap">
                {FIX_MODES.map((m) => (
                  <label key={m} className="check" title={MODE_HELP[m]}>
                    <input type="radio" checked={mode === m} disabled={running} onChange={() => set((x) => void (x.mode = m))} />
                    {FIX_MODE_LABEL[m]}
                    {c.suggested?.mode === m && <span className="muted small-text">(おすすめ)</span>}
                  </label>
                ))}
                {mode === "scene" && (
                  <select value={sceneOf(c)} disabled={running} onChange={(e) => set((x) => void (x.scene = Number(e.target.value)))}>
                    {scenes.map((_, k) => (
                      <option key={k} value={k}>
                        {props.unit === "回" ? `${k + 1}回目` : `場面${k + 1}`}を書き直す
                      </option>
                    ))}
                  </select>
                )}
              </div>
              <span>{MODE_HELP[mode]}</span>
            </div>
            {c.draft && c.draft.mode !== mode && <p className="muted small-text">いまの修正案は「{FIX_MODE_LABEL[c.draft.mode]}」で作ったものです。直し方を変えたら、作り直してください。</p>}
            {stale && <p className="error small-text">修正案を作った後に本文が変わっています。今の本文で作り直すには「やり直す」を押してください。</p>}
            {c.draft && <DraftView draft={c.draft} story={story} scenes={scenes} unit={props.unit} />}
            <div className="row wrap issue-actions">
              {c.draft ? (
                <>
                  <button className={later.length ? "small" : "small primary"} disabled={running} title="修正案を本文に当てます。当てる前の本文は残り、後で戻せます" onClick={() => adopt(false)}>
                    採用する
                  </button>
                  {later.length > 0 && (
                    <button className="small primary" disabled={running} title="採用して、後の話に食い違いがないかを確かめます(後の話は自動では直しません)" onClick={() => adopt(true)}>
                      採用して以降の話を確認
                    </button>
                  )}
                  <button className="small" disabled={running} onClick={() => props.run([{ episode: index, task: { kind: "fixDraft", id: c.id } }])}>
                    やり直す
                  </button>
                </>
              ) : (
                <button className="small primary" disabled={running} onClick={() => props.run([{ episode: index, task: { kind: "fixDraft", id: c.id } }])}>
                  修正案を作る
                </button>
              )}
              <button
                className="small"
                disabled={running}
                onClick={() =>
                  set((x) => {
                    x.state = "cancelled";
                    delete x.draft;
                  })
                }
              >
                取り消す
              </button>
            </div>
          </>
        )}

        {c.state === "applied" && (
          <>
            <label className="field">
              <span>修正で正しくなった事実(以降の話の確認に使います。直せます)</span>
              <textarea rows={2} value={c.change ?? ""} onChange={(e) => set((x) => void (x.change = e.target.value))} />
            </label>
            <div className="row wrap issue-actions">
              {later.length > 0 && (
                <button className="small primary" disabled={running} title="後の話の本文・あらすじ・構成に、この修正と食い違う所がないかを確かめます" onClick={() => props.run(impactJobs(a, index, impactSourceOf(story, c)))}>
                  以降の話を確認{checked.length ? "し直す" : ""}
                </button>
              )}
              <button
                className="small"
                disabled={running || !props.canRevert}
                title={props.canRevert ? "この修正を採用する前の本文・構成・設定資料に戻します" : "最後に採用した修正から順に戻せます"}
                onClick={() => {
                  if (!window.confirm("この修正を採用する前の本文・構成・設定資料と、この話の経緯に戻します。よろしいですか?")) return;
                  let restored = true;
                  control.mutateAnthology((d) => void ({ historyRestored: restored } = revertInSeries(d, index, c.id)));
                  // 経緯の控えがない(以前に採用した)ものは、戻した本文から経緯と要約を作り直す
                  if (!restored) props.run([{ episode: index, task: { kind: "refresh" } }]);
                }}
              >
                この修正の前に戻す
              </button>
            </div>
            {checked.length > 0 && (
              <div className="stack">
                {checked.map((k) => (
                  <ImpactCard key={k} index={k} episode={a.episodes[k]} control={control} running={running} />
                ))}
                {later.length > checked.length && <p className="muted small-text">まだ確認していない後の話があります(本文を作った後などに、もう一度確認してください)。</p>}
              </div>
            )}
          </>
        )}
      </div>
    </li>
  );
}

/** 修正案の中身 */
function DraftView({ draft: d, story, scenes, unit }: { draft: FixDraft; story: Story; scenes: string[]; unit: string }) {
  const ch = story.chapters[0];
  const next = splitScenes(d.body);
  const label = (k: number) => (unit === "回" ? `${k + 1}回目` : `場面${k + 1}`);
  const changedScenes = next.map((t, k) => ({ t, k })).filter(({ t, k }) => t !== scenes[k]);
  const open = (d.issues ?? []).filter((x) => !x.applied && !x.state).length;
  return (
    <div className="draft stack">
      <div>
        <strong>修正案</strong>
        <span className="muted small-text">({FIX_MODE_LABEL[d.mode]}・{time(d.createdAt)})</span>
      </div>
      <div className="small-text">修正で正しくなる事実:{d.change}</div>
      {(d.synopsis !== undefined || d.plan !== undefined || d.beats || d.notes?.length || d.sceneTitles) && (
        <details>
          <summary>あらすじ・構成・設定資料の変更</summary>
          {d.synopsis !== undefined && <Change label="あらすじ" from={story.synopsis} to={d.synopsis} />}
          {d.plan !== undefined && ch && <Change label="章のあらすじ" from={ch.plan} to={d.plan} />}
          {d.beats?.map((b, k) => b !== ch?.beats[k] && <Change key={k} label={`${label(k)}の展開`} from={ch?.beats[k] ?? ""} to={b} />)}
          {d.sceneTitles?.map((t, k) => t !== ch?.sceneTitles?.[k] && <Change key={k} label={`${label(k)}のサブタイトル`} from={ch?.sceneTitles?.[k] ?? ""} to={t} />)}
          {d.notes?.map((n) => (
            <Change key={n.name} label={`設定資料「${n.name}」の追記`} from={[...story.bible.characters, ...story.bible.places, ...story.bible.items, ...story.bible.terms].find((x) => x.name === n.name)?.notes ?? ""} to={n.notes} />
          ))}
        </details>
      )}
      {d.mode === "partial" ? (
        <>
          {(d.edits ?? []).map((e, k) => (
            <div key={k} className="small-text">
              <div className="quote">{label(e.scene)}:「{e.quote}」</div>
              <div>→ {e.replacement}</div>
            </div>
          ))}
          {!d.edits?.length && <p className="muted small-text">当てられる置き換えがありませんでした。指摘を書き直すか、書き直しの直し方を選んでください。</p>}
          {(d.skipped ?? []).map(({ edit, reason }, k) => (
            <div key={k} className="muted small-text">
              当てない:「{edit.quote.slice(0, 60)}」({reason})
            </div>
          ))}
        </>
      ) : (
        changedScenes.map(({ t, k }) => (
          <details key={k} open={changedScenes.length === 1}>
            <summary>
              {label(k)}の書き直し({countChars(t).toLocaleString()}字)
            </summary>
            <div className="draft-compare">
              <div>
                <div className="muted small-text">修正案</div>
                <div className="prose">{t}</div>
              </div>
              <div>
                <div className="muted small-text">今の本文</div>
                <div className="prose muted">{scenes[k] ?? ""}</div>
              </div>
            </div>
          </details>
        ))
      )}
      {open > 0 && <p className="small-text">書き直した本文の校閲で、要確認の指摘が {open}件 あります(採用すると、本文の指摘の一覧に入ります)。</p>}
    </div>
  );
}

function Change({ label, from, to }: { label: string; from: string; to: string }) {
  return (
    <div className="small-text change">
      <div className="muted">{label}</div>
      <div className="muted">前:{from || "(なし)"}</div>
      <div>後:{to || "(なし)"}</div>
    </div>
  );
}

/** 前の話の修正の影響を確認した結果。話ごとに、部分修正を当てる・書き直す・そのまま、を選ぶ */
function ImpactCard({ index, episode: e, control, running, here }: { index: number; episode: Story; control: CorrectionControl; running: boolean; here?: boolean }) {
  const r = e.impact!;
  const { anthology: a } = control;
  const mutate = control.mutateEpisode(index);
  const run = (jobs: Job[]) => jobs.length && control.execute(jobs);
  const auto = r.items.filter((x) => x.auto).length;
  const written = !!e.chapters[0]?.body.trim();
  // この確認をもとに、この話で採用した修正(さらに後の話を確認するため)
  const follow = [...(e.corrections ?? [])].reverse().find((c) => c.state === "applied" && c.origin?.correctionId === r.source.correctionId);
  const pending = (e.corrections ?? []).find((c) => c.state === "open" && c.origin?.correctionId === r.source.correctionId);
  const decision = r.decision === "partial" ? "部分修正を当てた" : r.decision === "rewrite" ? "書き直す" : r.decision === "keep" ? "そのまま" : "";
  const nothing = !r.items.length && !r.outline;
  const missing = impactFailures(r, (si) => `${si + 1}回目`);
  const from = a.episodes.findIndex((x) => x.id === r.source.episodeId);

  // 元になった修正の話を作り直した・修正を元に戻したなどで、もう当てはまらない確認の結果(以前のデータに残っていたもの)
  if (impactIsStale(a, r)) {
    return (
      <div className="impact">
        <div className="row wrap between">
          <span className="muted small-text">
            「{r.source.title}」の修正による確認結果は、元になった修正がなくなった(話を作り直した・修正を元に戻したなど)ため、使えません。
          </span>
          <button className="small" disabled={running} onClick={() => control.mutateAnthology((d) => void settleImpacts(d))}>
            片付ける
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="impact">
      <div className="row wrap between">
        <strong>
          {here ? `第${from + 1}話「${r.source.title}」の修正による確認結果` : `第${index + 1}話「${e.title}」`}
        </strong>
        <span className="muted small-text">
          {time(r.checkedAt)}に確認{decision && `・${decision}`}
        </span>
      </div>
      {!written && <p className="muted small-text">本文はまだありません(あらすじ・構成だけを確認しました)。</p>}
      {missing && (
        <p className="error small-text">
          確認できなかったところがあります:{missing}。食い違いがないとは言えないので、「この話を確認し直す」で確認してください。
        </p>
      )}
      {impactClean(r) && <p className="small-text">食い違う所は見つかりませんでした。</p>}
      {r.items.length > 0 && (
        <ul className="impact-items">
          {r.items.map((x, k) => (
            <li key={k} className="small-text">
              <div>
                {x.scene + 1}回目:{x.problem}
              </div>
              <div className="quote">「{x.quote}」</div>
              {x.replacement && <div>→ {x.replacement}</div>}
              {x.note && <div className="muted">({x.note})</div>}
            </li>
          ))}
        </ul>
      )}
      {r.rewrite && <p className="small-text">置き換えだけでは直しきれないため、この話の書き直しをすすめます。{r.reason && <span className="muted">({r.reason})</span>}</p>}
      {r.outline && (
        <details>
          <summary>あらすじ・構成・設定資料の更新案{r.outlineApplied ? "(当てました)" : ""}</summary>
          {r.outline.reason && <p className="muted small-text">{r.outline.reason}</p>}
          {r.outline.synopsis !== undefined && <Change label="あらすじ" from={e.synopsis} to={r.outline.synopsis} />}
          {r.outline.plan !== undefined && <Change label="章のあらすじ" from={e.chapters[0]?.plan ?? ""} to={r.outline.plan} />}
          {r.outline.beats?.map((b, k) => b !== e.chapters[0]?.beats[k] && <Change key={k} label={`${k + 1}回目の展開`} from={e.chapters[0]?.beats[k] ?? ""} to={b} />)}
          {r.outline.notes?.map((n) => <Change key={n.name} label={`設定資料「${n.name}」の追記`} from="" to={n.notes} />)}
        </details>
      )}
      <div className="row wrap issue-actions">
        {!here && (
          <button className="small" onClick={() => control.onOpen(index)}>
            この話を開く
          </button>
        )}
        {auto > 0 && !r.decision && (
          <button
            className="small"
            disabled={running}
            title={missing ? "確認できなかったところがあります。先に確認し直すことをおすすめします" : "置き換えで直せる箇所を、この話に当てます(元に戻せます)"}
            onClick={() => {
              const warning = partialWarning(r, (si) => `${si + 1}回目`);
              if (warning && !window.confirm(warning)) return;
              control.mutateAnthology((d) => adoptInSeries(d, index, (s) => void applyImpactPartial(s, s.lines ?? [])));
              run([{ episode: index, task: { kind: "refresh" } }]);
            }}
          >
            部分修正を当てる({auto}件)
          </button>
        )}
        {written && !nothing && !r.decision && (
          <button
            className="small"
            disabled={running}
            title="この話を、前の話の修正に合わせて書き直す修正案を作ります(採用するまで本文は変わりません)"
            onClick={() => {
              let id: string | undefined;
              mutate((s) => void (id = impactRewriteCorrection(s)));
              if (id) run([{ episode: index, task: { kind: "fixDraft", id } }]);
            }}
          >
            この話を書き直す
          </button>
        )}
        {r.outline && !r.outlineApplied && (
          <button className="small" disabled={running} title="あらすじ・構成・設定資料の更新案を、この話に当てます(元に戻せます)" onClick={() => control.mutateAnthology((d) => adoptInSeries(d, index, (s) => void applyImpactOutline(s)))}>
            あらすじ・構成の更新案を当てる
          </button>
        )}
        {missing && (
          <button className="small" disabled={running} title="同じ修正について、この話をもう一度確認します" onClick={() => run([{ episode: index, task: { kind: "impact", source: r.source } }])}>
            この話を確認し直す
          </button>
        )}
        {!nothing && !r.decision && (
          <button className="small" disabled={running} onClick={() => mutate((s) => void (s.impact && (s.impact.decision = "keep")))}>
            そのまま
          </button>
        )}
        {r.decision && (
          <button className="small" disabled={running} onClick={() => mutate((s) => void (s.impact && delete s.impact.decision))}>
            選び直す
          </button>
        )}
        {pending && <span className="muted small-text">書き直しの修正案は、この話の「本文への指摘」で確かめて採用してください。</span>}
        {follow && index < a.episodes.length - 1 && (
          <button
            className="small"
            disabled={running}
            title="この話を直した内容で、さらに後の話を確認します"
            onClick={() => run(impactJobs(a, index, impactSourceOf(e, follow)))}
          >
            さらに後の話を確認
          </button>
        )}
      </div>
    </div>
  );
}
