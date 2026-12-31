import { useEffect, useRef, useState, type ReactNode } from "react";
import type { Anthology, AnthologyMode, CharacterSheet, Concept, Entry, EntryKind, Settings, SharedCharacter, SpeechRule, Story } from "../types";
import type { GachaControl, Job, RunState } from "../hooks";
import type { Task } from "../lib/pipeline";
import { useAssist } from "../lib/assist";
import { createEpisode, isUndecided } from "../lib/storage";
import { anthologyBook } from "../lib/epub";
import { countChars, storyChars } from "../lib/text";
import { ConceptGacha, cleanKeywords, initialGacha, type GachaState } from "./ConceptGacha";
import type { Mutate } from "./StoryDetail";
import type { ArtControl } from "./tabs/ArtTab";
import { ArtView } from "./tabs/ArtView";
import { isWeb } from "../lib/platform";
import { keepPlace, readPlace } from "../lib/place";
import { OverviewTab } from "./tabs/OverviewTab";
import { ProductionTab } from "./tabs/ProductionTab";
import { SceneBodyTab } from "./tabs/SceneBodyTab";
import type { CorrectionControl } from "./tabs/CorrectionPanel";
import { BibleTab } from "./tabs/BibleTab";
import { ExportTab } from "./tabs/ExportTab";
import { BracketSelect, Field, PreviousStory, RubyRulesEditor, StoryRulesField, Section, SectionMenu } from "./ui";
import { buildRubyRules } from "../lib/notation";
import { CastEditor } from "./CastEditor";
import {
  applyConcept,
  castOf,
  clearHistory,
  firstEpisodeOf,
  isKakuyomu,
  isSeries,
  resetEpisode,
  sharedContextFor,
  sharedEntries,
  toShared,
  toSharedEntry,
} from "../lib/anthology";
import { settleImpacts } from "../lib/correction";
import { SharedEntriesEditor } from "./SharedEntriesEditor";
import { KakuyomuPosts } from "./Kakuyomu";
import { parseRules } from "../lib/rules";
import { parseLines, sameName } from "../lib/text";

/** 短編集の種類の選択 */
export function ModeSelect(props: { mode: AnthologyMode; onChange: (m: AnthologyMode) => void }) {
  const options: [AnthologyMode, string, string][] = [
    ["series", "連作短編", "共通の登場人物・世界観で、話の順に時間が進みます。前の話で起きたことが後の話に引き継がれます。"],
    ["omnibus", "オムニバス", "各話が独立した物語です。共通の登場人物を出すことはできますが、話をまたいだ経緯は引き継ぎません。"],
  ];
  return (
    <div className="stack">
      {options.map(([value, label, desc]) => (
        <label key={value} className="check">
          <input type="radio" checked={props.mode === value} onChange={() => props.onChange(value)} />
          <span>
            <strong>{label}</strong> <span className="muted small-text">{desc}</span>
          </span>
        </label>
      ))}
    </div>
  );
}

type MutateAnthology = (m: (draft: Anthology) => void) => void;

const TABS = [
  ["episodes", "話の一覧と制作"],
  ["info", "短編集の情報"],
  ["kakuyomu", "カクヨム投稿"],
  ["art", "表紙・挿絵"],
  ["export", "EPUB出力"],
] as const;
type TabId = (typeof TABS)[number][0];

/** 短編集とカクヨム連載で表示するタブと名前(画像の作業は PC のアプリだけで行う) */
const tabsFor = (serial: boolean) =>
  TABS.filter(([id]) => (serial || id !== "kakuyomu") && (!isWeb || id !== "art")).map(([id, label]) => [id, serial && id === "info" ? "連載の情報" : label] as const);

const REBUILD_CONCEPT_QUESTION =
  "あらすじも作り直しますか?\n\n" +
  "[OK] あらすじから作り直す(前の話の内容を踏まえて、あらすじを自動で作り直します)\n" +
  "[キャンセル] あらすじは今のまま、設定資料・構成・本文だけを作り直す";

function episodeStatus(e: Story): string {
  if (isUndecided(e)) return "未決定";
  if (e.status === "done") return "完成";
  if (e.bible.generated || e.chapters.length) return "執筆中";
  return "概要決定";
}

const conceptOf = (e: Story): Concept => ({
  title: e.title,
  tagline: e.tagline,
  genre: e.genre,
  synopsis: e.synopsis,
  characters: e.characters,
});

export function AnthologyDetail(props: {
  anthology: Anthology;
  settings: Settings;
  run: RunState;
  mutate: MutateAnthology;
  start: (t: Task, episode: number) => void;
  execute: (jobs: Job[]) => void;
  stop: () => void;
  art: ArtControl;
  gacha: GachaControl;
  onBack: () => void;
  /** 複製して作り直す(新しく作れるのはカクヨム連載だけなので、短編集では渡さない) */
  onDuplicate?: () => void;
}) {
  const { anthology: a, run, mutate } = props;
  const serial = isKakuyomu(a);
  const [tab, setTab] = useState<TabId>("episodes");
  const [selected, setSelected] = useState(() => readPlace(a.id) ?? Math.max(0, a.episodes.findIndex((e) => e.status !== "done")));
  useEffect(() => keepPlace(a.id, selected), [a.id, selected]);
  // 話ごとのガチャの入力(話を切り替えても失わないようにここで持つ。引いた案は PC とブラウザーで共有する)
  const [gachas, setGachas] = useState<Record<string, GachaState>>({});

  const mine = run.docId === a.id;
  const runningHere = run.running && mine;
  const busyElsewhere = run.running && !mine;
  const index = Math.min(selected, a.episodes.length - 1);
  const ep = a.episodes[index];
  const decided = a.episodes.filter((e) => !isUndecided(e));
  // おまかせ:概要が未決定の話も、直前までの話を踏まえてあらすじを自動で作ってから生成する
  const auto = a.autoConcept ?? true;
  const pending = a.episodes.map((e, i) => ({ e, i })).filter(({ e }) => e.status !== "done" && (auto || !isUndecided(e)));
  const totalChars = a.episodes.reduce((n, e) => n + storyChars(e), 0);

  // ガチャの初期値は、話に保存してある「仕込み」(タイトル・キーワード・補足・セリフ)から作る
  const initialFor = (e: Story | undefined) =>
    initialGacha(e?.keywords ?? a.keywords, e?.note ?? a.note, { title: e?.plannedTitle, lines: e?.lines, forbidden: e?.forbidden });
  const gachaFor = (e: Story) => gachas[e.id] ?? initialFor(e);
  const updateGacha = (id: string) => (fn: (s: GachaState) => GachaState) =>
    setGachas((g) => ({ ...g, [id]: fn(g[id] ?? initialFor(a.episodes.find((e) => e.id === id))) }));

  /**
   * 連載全体を書き換える。書き換えた後に、もう当てはまらない影響の確認の結果(元になった修正の話を作り直した・
   * 修正を元に戻した・1つ前と入れ替えたなど)を片付ける。
   */
  const mutateSeries = (m: (d: Anthology) => void) =>
    mutate((d) => {
      m(d);
      settleImpacts(d);
    });

  const mutateEpisode =
    (i: number): Mutate =>
    (m) =>
      mutateSeries((d) => m(d.episodes[i]));

  const addEpisode = () => {
    mutate((d) => void d.episodes.push(createEpisode(d)));
    setSelected(a.episodes.length);
  };

  const removeEpisode = (i: number) => {
    const e = a.episodes[i];
    if (!window.confirm(`第${i + 1}話${e.title ? `「${e.title}」` : ""}を削除します。元に戻せません。よろしいですか?`)) return;
    mutateSeries((d) => void d.episodes.splice(i, 1));
    setSelected(Math.max(0, Math.min(i, a.episodes.length - 2)));
  };

  /** 概要を未決定に戻し、今の案を【元の案】としてガチャをやり直す。 */
  const redoEpisode = (i: number) => {
    const e = a.episodes[i];
    const hasWork = e.bible.generated || e.chapters.length > 0;
    if (hasWork && !window.confirm(`第${i + 1}話の設定資料と本文を作り直すために、ガチャからやり直します。今の内容は「1つ前」として残り、後で戻せます(残るのは1つ前だけです)。よろしいですか?`)) return;
    setGachas((g) => ({
      ...g,
      [e.id]: initialGacha(e.keywords, e.note ?? "", { title: e.plannedTitle, lines: e.lines, forbidden: e.forbidden }),
    }));
    props.gacha.reset([e.id], [{ concept: conceptOf(e), keywords: [...e.keywords], note: e.note ?? "", lines: e.lines ?? [], forbidden: e.forbidden, origin: true }]);
    // 本文を作り直すので、この話の指摘・修正案・影響の確認の結果と、この話の修正をもとにした後の話の確認の結果も片付ける
    mutateSeries((d) => {
      resetEpisode(d.episodes[i], true);
      clearHistory(d, [e.id]);
    });
  };

  /**
   * i 番目の話から後ろを、最新の共通設定と経緯で作り直す。
   * 前の話の「要確認」を直した後に、その内容を後の話へ反映させるために使う。
   */
  const rebuildFrom = (i: number) => {
    const count = a.episodes.length - i;
    if (!window.confirm(`第${i + 1}話から最後まで(${count}話)の設定資料・構成・本文を、順に作り直します。今の内容は話ごとに「1つ前」として残り、後で戻せます(残るのは1つ前だけです)。よろしいですか?`)) return;
    const concept = window.confirm(REBUILD_CONCEPT_QUESTION);
    const ids = a.episodes.slice(i).map((e) => e.id);
    setGachas((g) => Object.fromEntries(Object.entries(g).filter(([id]) => !ids.includes(id))));
    props.gacha.reset(ids, []);
    mutateSeries((d) => {
      d.episodes.slice(i).forEach((e) => resetEpisode(e, concept));
      clearHistory(d, ids);
    });
    props.execute(
      a.episodes
        .map((e, k) => ({ e, k }))
        .filter(({ e, k }) => k >= i && (concept || auto || !isUndecided(e)))
        .map(({ k }) => ({ episode: k, task: { kind: "all" as const }, auto: concept || auto })),
    );
  };

  /**
   * 設定資料の場所・品物・用語を共通の設定にする。
   * 登録した話を「登場する話」にするので、それより前の話を作り直しても出てこない。
   * 品物は、その話の途中で手に入れたものとして登録する(「短編集の情報」タブで変更できる)。
   */
  const promoteEntry = (i: number, kind: EntryKind, e: Entry) =>
    mutate((d) => {
      d.shared ??= {};
      const list = (d.shared[kind] ??= []);
      if (list.some((x) => sameName(x.name, e.name))) return;
      list.push(
        toSharedEntry(e, {
          fromEpisodeId: i > 0 ? d.episodes[i].id : undefined,
          acquire: kind === "items" && i > 0 ? "during" : undefined,
        }),
      );
    });

  /** 設定資料の人物を共通の登場人物にし、この話の出演者にする */
  const promote = (i: number, c: CharacterSheet) =>
    mutate((d) => {
      d.cast ??= [];
      let hit = d.cast.find((x) => sameName(x.name, c.name));
      if (!hit) {
        hit = toShared(c);
        d.cast.push(hit);
      }
      const e = d.episodes[i];
      e.castIds = [...new Set([...(e.castIds ?? []), hit.id])];
    });

  const setCastIds = (i: number, ids: string[]) => mutate((d) => void (d.episodes[i].castIds = ids));

  const decide = (i: number, c: Concept, keywords: string[], note: string, lines: string[], forbidden?: string) =>
    mutate((d) => applyConcept(d.episodes[i], c, keywords, note, lines, forbidden));

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <button className="link" onClick={props.onBack}>
            {serial ? "← 連載の一覧へ" : "← 短編集の一覧へ"}
          </button>
          <h2>
            {a.title || (serial ? "(無題の連載)" : "(無題の短編集)")} <span className="badge">{serial ? "カクヨム連載" : "短編集"}</span>
          </h2>
          <span className="muted small-text">
            全{a.episodes.length}話(概要決定 {decided.length} / 完成 {a.episodes.filter((e) => e.status === "done").length})・
            {totalChars.toLocaleString()}字
          </span>
        </div>
        <div className="row">
          {runningHere && <span className="running">● 生成中:{run.stage}</span>}
          {props.onDuplicate && (
            <button
              disabled={runningHere}
              title="設定(共通の登場人物・場所・品物、掲載情報、各話の仕込みなど)を引き継いで、新しく作り直します。元の作品は残ります。"
              onClick={props.onDuplicate}
            >
              複製して作り直す
            </button>
          )}
        </div>
      </header>

      <nav className="tabs">
        {tabsFor(serial).map(([id, label]) => (
          <button key={id} className={tab === id ? "active" : ""} onClick={() => setTab(id)}>
            {label}
          </button>
        ))}
      </nav>

      {busyElsewhere && <p className="notice">別の物語を生成中のため、生成は開始できません。</p>}

      {tab === "episodes" && (
        <div className="stack">
          <Section
            title="まとめて自動生成"
            actions={
              runningHere ? (
                <button className="danger" onClick={props.stop}>
                  ■ 停止
                </button>
              ) : (
                <button
                  className="primary"
                  disabled={run.running || pending.length === 0}
                  onClick={() => props.execute(pending.map(({ i }) => ({ episode: i, task: { kind: "all" }, auto })))}
                >
                  ▶ 未完成の話をすべて生成({pending.length}話)
                </button>
              )
            }
          >
            <p className="muted small-text">
              未完成の話を、第1話から順に「設定資料 → 構成 → 執筆 → 校閲」まで生成します。各話はその話の設定資料と共通の設定だけを参照します。
              {isSeries(a) && "連作短編では、1話を書き終えるたびに共通の設定の経緯を更新し、次の話に引き継ぎます。"}
            </p>
            <label className="check">
              <input
                type="checkbox"
                checked={auto}
                disabled={runningHere}
                onChange={(e) => mutate((d) => void (d.autoConcept = e.target.checked))}
              />
              <span>
                <strong>おまかせ</strong>:概要が未決定の話は、あらすじも自動で作る
                <span className="muted small-text">
                  (直前の話が書き上がってから作るので、前の話の内容があらすじに反映されます。各話のタイトル・キーワード・セリフ・出演者だけ先に入れておけます)
                </span>
              </span>
            </label>
            <label className="check">
              <input
                type="checkbox"
                checked={a.stopOnIssues ?? false}
                disabled={runningHere}
                onChange={(e) => mutate((d) => void (d.stopOnIssues = e.target.checked))}
              />
              <span>
                「要確認」の指摘が残った話があれば、次の話へ進まずに止まる
                <span className="muted small-text">(オフの場合は最後まで生成します。後から直す場合は、各話の「この話以降を作り直す」が使えます)</span>
              </span>
            </label>
            {mine && run.error && <p className="error">エラー:{run.error}</p>}
            {mine && run.logs.length > 0 && (
              <details open={runningHere}>
                <summary>ログ</summary>
                <ul className="log">
                  {run.logs
                    .slice()
                    .reverse()
                    .map((l, i) => (
                      <li key={i}>{l}</li>
                    ))}
                </ul>
              </details>
            )}
          </Section>

          <div className="editor">
            <aside className="chapter-list">
              {a.episodes.map((e, i) => (
                <button key={e.id} className={i === index ? "active" : ""} onClick={() => setSelected(i)}>
                  <span>
                    第{i + 1}話 {e.title || <span className="muted">(未決定)</span>}
                  </span>
                  <small className="muted">
                    {run.running && run.storyId === e.id ? "● 生成中" : episodeStatus(e)}
                    {e.chapters.length ? ` ・${countChars(e.chapters.map((c) => c.body).join("")).toLocaleString()}字` : ""}
                  </small>
                </button>
              ))}
              <button disabled={runningHere} onClick={addEpisode}>
                ＋ 話を追加
              </button>
            </aside>

            {ep && (
              <EpisodePanel
                key={ep.id}
                anthology={a}
                index={index}
                episode={ep}
                settings={props.settings}
                run={run}
                gacha={gachaFor(ep)}
                updateGacha={updateGacha(ep.id)}
                onStep={(d) => {
                  const to = a.episodes[index + d];
                  if (!to) return;
                  // 次の話は最初から、前の話は最後の回から読む
                  keepPlace(to.id, d > 0 ? 0 : 99);
                  setSelected(index + d);
                }}
                pulls={props.gacha}
                mutate={mutateEpisode(index)}
                start={(t) => props.start(t, index)}
                stop={props.stop}
                structureLocked={runningHere}
                onDecide={(c, kws, note, lines, forbidden) => decide(index, c, kws, note, lines, forbidden)}
                onRebuildFrom={() => rebuildFrom(index)}
                onUpdateHistory={() => props.execute([{ episode: index, task: { kind: "all" }, historyOnly: true }])}
                onPromoteEntry={(kind, e) => promoteEntry(index, kind, e)}
                onRedo={() => redoEpisode(index)}
                onRemove={() => removeEpisode(index)}
                onPromote={(c) => promote(index, c)}
                onCastIds={(ids) => setCastIds(index, ids)}
                correction={
                  serial
                    ? {
                        anthology: a,
                        index,
                        execute: props.execute,
                        mutateEpisode,
                        mutateAnthology: mutateSeries,
                        onOpen: (i) => {
                          setSelected(i);
                          document.querySelector(".main")?.scrollTo({ top: 0 });
                        },
                      }
                    : undefined
                }
                onShowBible={() => {
                  setTab("info");
                  window.setTimeout(() => document.getElementById("episode-bible")?.scrollIntoView({ block: "start" }), 0);
                }}
              />
            )}
          </div>
        </div>
      )}

      {tab === "info" && (
        <InfoTab
          anthology={a}
          mutate={mutate}
          settings={props.settings}
          bible={
            serial && (
              <EpisodeBible
                anthology={a}
                selected={index}
                onSelect={setSelected}
                mutate={mutate}
                start={props.start}
                running={run.running}
                onPromote={promote}
                onPromoteEntry={promoteEntry}
              />
            )
          }
        />
      )}
      {tab === "kakuyomu" && <KakuyomuPosts anthology={a} mutate={mutate} start={props.start} running={run.running} settings={props.settings} />}
      {tab === "art" && <ArtView doc={a} settings={props.settings} update={props.art.update} />}
      {tab === "export" && (
        <ExportTab
          title={a.title}
          titlePlace={isKakuyomu(a) ? "「連載の情報」タブの「連載の名前(作品名)」" : "「短編集の情報」タブの「タイトル」"}
          author={a.author}
          defaultAuthor={props.settings.author}
          onAuthor={(v) => mutate((d) => void (d.author = v))}
          hasBody={a.episodes.some((e) => e.chapters.some((c) => c.body))}
          note="本文のある話だけを、話の順に1冊にまとめます(各話が目次の1項目になります)。"
          makeBook={(author, includeBible) => anthologyBook(a, author, includeBible)}
          doc={a}
        />
      )}
    </div>
  );
}

function EpisodePanel(props: {
  anthology: Anthology;
  index: number;
  episode: Story;
  settings: Settings;
  run: RunState;
  gacha: GachaState;
  updateGacha: (fn: (s: GachaState) => GachaState) => void;
  pulls: GachaControl;
  /** 隣の話へ移る */
  onStep: (d: 1 | -1) => void;
  mutate: Mutate;
  start: (t: Task) => void;
  stop: () => void;
  /** 生成中は話の追加・削除・やり直しを禁止する(生成中の話の位置がずれるため) */
  structureLocked: boolean;
  onDecide: (c: Concept, keywords: string[], note: string, lines: string[], forbidden?: string) => void;
  onRebuildFrom: () => void;
  onUpdateHistory: () => void;
  onPromoteEntry: (kind: EntryKind, e: Entry) => void;
  onRedo: () => void;
  onRemove: () => void;
  onPromote: (c: CharacterSheet) => void;
  onCastIds: (ids: string[]) => void;
  /** カクヨム連載:設定資料は「連載の情報」タブにあるので、そこを開く */
  onShowBible: () => void;
  /** カクヨム連載:本文への指摘と、以降の話の確認 */
  correction?: CorrectionControl;
}) {
  const { anthology: a, index, episode: ep, run } = props;
  const serial = isKakuyomu(a);
  const infoTab = serial ? "連載の情報" : "短編集の情報";
  const cast = a.cast ?? [];
  // この話に渡される共通の設定(登場する話より前のものは渡されない)
  const passed = sharedContextFor(a, index).entries ?? [];
  const notYet = sharedEntries(a).filter((x) => firstEpisodeOf(a, x.entry) > index);
  const hasShared = passed.length > 0 || notYet.length > 0;
  const picker = (cast.length > 0 || hasShared) && (
    <div className="stack">
      {cast.length > 0 && (
        <CastPicker
          cast={cast}
          selected={ep.castIds ?? []}
          onChange={props.onCastIds}
          locked={ep.bible.generated}
          series={isSeries(a)}
        />
      )}
      {hasShared && (
        <div className="field">
          <span>この話での共通の場所・品物・用語(「{infoTab}」タブで変更できます)</span>
          <div className="row wrap">
            {passed.map((e) => (
              <span key={e.kind + e.name} className={e.status === "acquire" ? "tag tag-strong" : "tag"}>
                {e.name}
                {e.status === "acquire" && (e.acquireAt === "last" ? ":最後の場面で手に入れる" : ":この話の途中で手に入れる")}
              </span>
            ))}
            {notYet.map((x) => (
              <span key={x.kind + x.entry.id} className="tag tag-off" title="登場する話より前なので、この話には渡されません">
                {x.entry.name}:まだ登場しない
              </span>
            ))}
          </div>
        </div>
      )}
    </div>
  );
  const [tab, setTab] = useState<"overview" | "production" | "body" | "bible">(
    ep.chapters.some((c) => c.body) ? "body" : "production",
  );
  const n = index + 1;
  const target = ep.plan.scenes * ep.plan.charsPerScene;
  const otherTitles = a.episodes.filter((e) => e.id !== ep.id && e.title).map((e) => e.title);
  const runningThis = run.running && run.storyId === ep.id;
  const undecided = isUndecided(ep);

  // 概要を決定したら「制作」タブを開き、画面を先頭に戻す(決定ボタンは画面の下の方にあるため)
  const wasUndecided = useRef(undecided);
  useEffect(() => {
    if (wasUndecided.current && !undecided) {
      setTab("production");
      document.querySelector(".main")?.scrollTo({ top: 0 });
    }
    wasUndecided.current = undecided;
  }, [undecided]);

  // 概要が未決定のあいだは、ガチャ欄の入力(タイトル・キーワード・補足・セリフ)を「仕込み」として話に保存する。
  // おまかせ生成は、この仕込みを使ってあらすじを自動で作る。
  const forbiddenDraft = props.gacha.forbidden.trim() ? props.gacha.forbidden : "";
  const prep = JSON.stringify([props.gacha.keywords, props.gacha.note, props.gacha.title.trim(), parseLines(props.gacha.lines), forbiddenDraft]);
  const saved = JSON.stringify([ep.keywords, ep.note ?? "", ep.plannedTitle ?? "", ep.lines ?? [], ep.forbidden ?? ""]);
  const seen = useRef("");
  useEffect(() => {
    const typed = seen.current !== "" && seen.current !== prep;
    seen.current = prep;
    if (!undecided || prep === saved) return;
    if (!typed) {
      // 入力欄はそのままで、話の方が変わった(PC とブラウザーの両方で開いていて、相手が直した)ときは、入力欄を合わせる
      const [keywords, note, title, lines, forbidden] = JSON.parse(saved) as [string[], string, string, string[], string];
      props.updateGacha((s) => ({ ...s, keywords, note, title, lines: lines.join("\n"), forbidden }));
      return;
    }
    const [keywords, note, title, lines, forbidden] = JSON.parse(prep) as [string[], string, string, string[], string];
    props.mutate((s) => Object.assign(s, { keywords, note, plannedTitle: title, lines, forbidden: forbidden || undefined }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prep, saved, undecided]);

  if (undecided) {
    return (
      <div className="stack grow">
        <div className="row between">
          <h3>第{n}話 — 概要をガチャで決める</h3>
          <button className="small danger" disabled={props.structureLocked} onClick={props.onRemove}>
            この話を削除
          </button>
        </div>
        <PreviousStory story={ep} running={props.structureLocked} mutate={props.mutate} />
        <p className="muted small-text">
          約{target.toLocaleString()}字の1話完結の短編として案を考えます。他の話とタイトル・内容が被らないようにします。
          ここに入力したタイトル・キーワード・補足・セリフ・禁止事項・出演者は保存され、ガチャを引かなくても「おまかせ」での生成時に使われます。
        </p>
        <ConceptGacha
          id={ep.id}
          control={props.pulls}
          state={props.gacha}
          update={props.updateGacha}
          short={{ chars: target }}
          avoidTitles={otherTitles}
          shared={sharedContextFor(a, index)}
          genre={a.genre}
          extra={picker}
          confirmLabel={`この案で第${n}話を決定 →`}
          onConfirm={(p) => props.onDecide(p.concept, cleanKeywords(p.keywords), p.note, p.lines, p.forbidden)}
        />
      </div>
    );
  }

  return (
    <div className="stack grow">
      <div className="row between wrap">
        <h3>
          第{n}話「{ep.title}」
        </h3>
        <div className="row wrap">
          {runningThis && <span className="running">● {run.stage}</span>}
          <button
            className="small"
            disabled={props.structureLocked}
            title="この話の概要を未決定に戻し、今の案を【元の案】としてガチャを引き直します"
            onClick={props.onRedo}
          >
            ガチャからやり直す
          </button>
          {isSeries(a) && (
            <button
              className="small"
              disabled={run.running || !ep.chapters.some((c) => c.body)}
              title="この話の本文を読み直して、共通の設定の「これまでの経緯」を更新します。本文を直した後に使います。"
              onClick={props.onUpdateHistory}
            >
              経緯を本文から更新
            </button>
          )}
          <button
            className="small"
            disabled={run.running}
            title="この話から最後までを、最新の共通設定と経緯で作り直します"
            onClick={props.onRebuildFrom}
          >
            この話以降を作り直す
          </button>
          <button className="small danger" disabled={props.structureLocked} onClick={props.onRemove}>
            この話を削除
          </button>
        </div>
      </div>
      <PreviousStory story={ep} running={run.running} mutate={props.mutate} />
      <nav className="tabs">
        {(
          [
            ["overview", "概要"],
            ["production", "制作"],
            ["body", "本文"],
            ["bible", "設定資料"],
          ] as const
        )
          // カクヨム連載の設定資料は「連載の情報」タブにまとめている
          .filter(([id]) => !serial || id !== "bible")
          .map(([id, label]) => (
            <button key={id} className={tab === id ? "active" : ""} onClick={() => setTab(id)}>
              {label}
            </button>
          ))}
        {serial && (
          <button title="この話の設定資料を「連載の情報」タブで開きます" onClick={props.onShowBible}>
            設定資料 ↗
          </button>
        )}
      </nav>
      {tab === "overview" && (
        <div className="stack">
          {picker && <section className="card">{picker}</section>}
          <OverviewTab story={ep} mutate={props.mutate} />
        </div>
      )}
      {tab === "production" && (
        <ProductionTab
          story={ep}
          run={run}
          mutate={props.mutate}
          start={props.start}
          stop={props.stop}
          disabled={run.running && run.storyId !== ep.id}
        />
      )}
      {tab === "body" && (
        <SceneBodyTab
          story={ep}
          mutate={props.mutate}
          start={props.start}
          running={run.running}
          serial={serial}
          onStep={(d) => props.onStep(d)}
          prevEpisode={index > 0}
          nextEpisode={index < a.episodes.length - 1}
          hasSpeechRules={(a.speechRules ?? []).some((r) => r.who.trim())}
          correction={props.correction}
        />
      )}
      {tab === "bible" && !serial && (
        <BibleTab
          story={ep}
          mutate={props.mutate}
          start={props.start}
          running={run.running}
          onPromote={props.onPromote}
          isShared={(name) => castOf(a, ep).some((c) => sameName(c.name, name))}
          onPromoteEntry={props.onPromoteEntry}
          isSharedEntry={(kind, name) => sharedEntries(a).some((x) => x.kind === kind && sameName(x.entry.name, name))}
        />
      )}
    </div>
  );
}

/** 話に出演する共通の登場人物の選択 */
function CastPicker(props: {
  cast: SharedCharacter[];
  selected: string[];
  onChange: (ids: string[]) => void;
  /** 設定資料の作成後は、出演者を変えても設定資料に反映されない */
  locked: boolean;
  series: boolean;
}) {
  const toggle = (id: string) =>
    props.onChange(props.selected.includes(id) ? props.selected.filter((x) => x !== id) : [...props.selected, id]);
  return (
    <div className="field">
      <span>この話に登場する共通の登場人物(同一人物として扱います)</span>
      <div className="row wrap">
        {props.cast.map((c) => (
          <label key={c.id} className="check">
            <input type="checkbox" checked={props.selected.includes(c.id)} onChange={() => toggle(c.id)} />
            {c.name}
            {c.role && <span className="muted small-text">({c.role})</span>}
          </label>
        ))}
      </div>
      <small className="muted">
        {props.locked
          ? "設定資料は作成済みです。出演者を変えた場合は「制作」タブで設定資料を作り直してください。"
          : props.series
            ? "選んだ人物の設定と、前の話までの経緯がガチャ・設定資料・本文に引き継がれます。"
            : "選んだ人物の設定がガチャ・設定資料・本文に引き継がれます。"}
      </small>
    </div>
  );
}

/** カクヨム連載:各話の設定資料(「連載の情報」タブで、共通の設定と並べて見る) */
function EpisodeBible(props: {
  anthology: Anthology;
  selected: number;
  onSelect: (i: number) => void;
  mutate: MutateAnthology;
  start: (t: Task, episode: number) => void;
  running: boolean;
  onPromote: (i: number, c: CharacterSheet) => void;
  onPromoteEntry: (i: number, kind: EntryKind, e: Entry) => void;
}) {
  const { anthology: a, selected: i } = props;
  const ep = a.episodes[i];
  if (!ep) return null;
  return (
    <Section
      title="各話の設定資料"
      actions={
        <select value={i} onChange={(e) => props.onSelect(Number(e.target.value))}>
          {a.episodes.map((e, k) => (
            <option key={e.id} value={k}>
              第{k + 1}話 {e.title || "(未決定)"}
              {e.bible.generated ? "" : "(設定資料なし)"}
            </option>
          ))}
        </select>
      }
    >
      <p className="muted small-text">
        話ごとに、その話の本文で使う人物・場所・品物を書いた資料です。共通の登場人物・場所・品物はこの資料の先頭に入ります。
        次の話以降にも出したいものは「共通にする」で、上の共通の設定に登録できます。
      </p>
      {isUndecided(ep) ? (
        <p className="muted">この話はまだ概要が決まっていません。</p>
      ) : (
        <BibleTab
          key={ep.id}
          story={ep}
          mutate={(m) => props.mutate((d) => m(d.episodes[i]))}
          start={(t) => props.start(t, i)}
          running={props.running}
          onPromote={(c) => props.onPromote(i, c)}
          isShared={(name) => castOf(a, ep).some((c) => sameName(c.name, name))}
          onPromoteEntry={(kind, e) => props.onPromoteEntry(i, kind, e)}
          isSharedEntry={(kind, name) => sharedEntries(a).some((x) => x.kind === kind && sameName(x.entry.name, name))}
        />
      )}
    </Section>
  );
}

function InfoTab({
  anthology: a,
  mutate,
  settings,
  bible,
}: {
  anthology: Anthology;
  mutate: MutateAnthology;
  settings: Settings;
  /** カクヨム連載:各話の設定資料 */
  bible?: ReactNode;
}) {
  const unstarted = a.episodes.filter((e) => !e.chapters.length).length;
  const label = (id: string) => {
    const i = a.episodes.findIndex((e) => e.id === id);
    return i < 0 ? "(削除された話)" : `第${i + 1}話「${a.episodes[i].title}」`;
  };
  const autoRubies = buildRubyRules(a.rubies ?? [], [...(a.cast ?? []), ...a.episodes.flatMap((e) => e.bible.characters)]).filter((r) => r.ruby);
  const sections: [string, string][] = [
    ["info-about", isKakuyomu(a) ? "連載の情報" : "短編集の情報"],
    ["info-world", isKakuyomu(a) ? "世界観" : "短編集の種類"],
    ["info-rules", "物語全体での決まり事"],
    ["info-speech", "セリフの括弧の決まり"],
    ["info-cast", "共通の登場人物"],
    ["info-shared", "共通の場所・品物・用語"],
    ["info-ruby", "特殊なルビ"],
    ...(bible ? ([["episode-bible", "各話の設定資料"]] as [string, string][]) : []),
  ];
  return (
    <div className="info-layout">
      <SectionMenu sections={sections} />
      <div className="stack">
      <Section id="info-about" title={isKakuyomu(a) ? "連載の情報" : "短編集の情報"}>
        <TitleField anthology={a} settings={settings} onChange={(v) => mutate((d) => void (d.title = v))} />
        <Field
          label="ジャンル(全話共通。空欄の場合は、話ごとにガチャで決まります)"
          value={a.genre ?? ""}
          placeholder={a.episodes.find((e) => e.genre)?.genre || "例:異世界ファンタジー、現代ラブコメ、ミステリー"}
          onChange={(v) =>
            mutate((d) => {
              d.genre = v;
              // 概要が決まっている話にも、共通のジャンルを反映する
              if (v.trim()) for (const e of d.episodes) if (e.title.trim() || e.synopsis.trim()) e.genre = v.trim();
            })
          }
        />
        <Field
          label="全話に共通するキーワード(読点区切り。概要が未決定の話のガチャの初期値になります)"
          value={a.keywords.join("、")}
          onChange={(v) => mutate((d) => void (d.keywords = v.split(/[,、，]+/).map((k) => k.trim()).filter(Boolean)))}
        />
        <Field label="全話に共通する補足の希望" rows={2} value={a.note} onChange={(v) => mutate((d) => void (d.note = v))} />
        <strong className="small-text">1話あたりの規模(既定値)</strong>
        <div className="two-col">
          <label className="field">
            <span>{isKakuyomu(a) ? "1話あたりの連載回数(場面数)" : "1話あたりの場面数"}</span>
            <input
              type="number"
              min={2}
              max={8}
              value={a.plan.scenes}
              onChange={(e) => mutate((d) => void (d.plan.scenes = Math.min(8, Math.max(2, Number(e.target.value) || 2))))}
            />
          </label>
          <label className="field">
            <span>{isKakuyomu(a) ? "1回分の文字数(目安)" : "1場面の文字数(目安)"}</span>
            <input
              type="number"
              min={600}
              max={4000}
              step={100}
              value={a.plan.charsPerScene}
              onChange={(e) => mutate((d) => void (d.plan.charsPerScene = Math.min(4000, Math.max(600, Number(e.target.value) || 600))))}
            />
          </label>
        </div>
        <p className="muted small-text">1話あたりの規模の既定値です。新しく追加する話に使われます。既存の話の規模は、各話の「制作」タブで変更できます。</p>
        <div className="row">
          <button
            disabled={unstarted === 0}
            onClick={() =>
              mutate((d) => {
                for (const e of d.episodes) {
                  if (!e.chapters.length) e.plan = { chapters: 1, scenes: d.plan.scenes, charsPerScene: d.plan.charsPerScene };
                }
              })
            }
          >
            構成がまだない話({unstarted}話)にこの規模を反映
          </button>
        </div>
      </Section>
      <Section id="info-world" title={isKakuyomu(a) ? "世界観" : "短編集の種類"}>
        {isKakuyomu(a) ? (
          <p className="muted small-text">カクヨム連載は連作短編として作ります(前の話の出来事が次の話に引き継がれます)。</p>
        ) : (
          <ModeSelect mode={a.mode ?? "omnibus"} onChange={(m) => mutate((d) => void (d.mode = m))} />
        )}
        <Field
          label="共通の世界観・舞台(全話に適用されます)"
          rows={3}
          value={a.world ?? ""}
          onChange={(v) => mutate((d) => void (d.world = v))}
        />
      </Section>
      <Section id="info-rules" title="物語全体での決まり事">
        <StoryRulesField value={a.rules} onChange={(v) => mutate((d) => void (d.rules = v))} />
      </Section>
      <Section id="info-speech" title="セリフの括弧の決まり">
        <SpeechRulesEditor rules={a.speechRules ?? []} onChange={(v) => mutate((d) => void (d.speechRules = v))} />
      </Section>
      <Section id="info-cast" title="共通の登場人物">
        <CastEditor
          cast={a.cast ?? []}
          onChange={(fn) =>
            mutate((d) => {
              d.cast = fn(d.cast ?? []);
              // セリフの括弧は、作成済みの各話の設定資料にも反映する(校閲の括弧の点検で使うため)
              for (const c of d.cast)
                for (const e of d.episodes)
                  for (const x of e.bible.characters) if (sameName(x.name, c.name)) x.bracket = c.bracket;
            })
          }
          id={a.id}
          context={{ title: a.title, keywords: a.keywords, note: a.note, world: a.world ?? "", rules: parseRules(a.rules) }}
          episodeLabel={label}
        />
      </Section>
      <Section id="info-shared" title="共通の場所・品物・用語">
        <SharedEntriesEditor
          shared={a.shared ?? {}}
          onChange={(fn) => mutate((d) => void (d.shared = fn(d.shared ?? {})))}
          id={a.id}
          context={{ title: a.title, keywords: a.keywords, note: a.note, world: a.world ?? "", cast: (a.cast ?? []).map((c) => c.name), rules: parseRules(a.rules) }}
          episodeLabel={label}
          episodes={a.episodes.map((e, i) => ({ id: e.id, label: `第${i + 1}話${e.title ? `「${e.title}」` : ""}` }))}
        />
      </Section>
      <Section id="info-ruby" title="特殊なルビ">
        <RubyRulesEditor rules={a.rubies ?? []} onChange={(v) => mutate((d) => void (d.rubies = v))} />
        {autoRubies.length > 0 && (
          <p className="muted small-text">現在、各話の初出に付くルビ:{autoRubies.map((r) => `${r.word}《${r.ruby}》`).join("、")}</p>
        )}
      </Section>
      {bible && <div id="episode-bible">{bible}</div>}
      </div>
    </div>
  );
}

/** 個人ではない話し手(視聴者のコメントなど)の括弧の決まりの編集 */
function SpeechRulesEditor({ rules, onChange }: { rules: SpeechRule[]; onChange: (v: SpeechRule[]) => void }) {
  const set = (i: number, patch: Partial<SpeechRule>) => onChange(rules.map((r, k) => (k === i ? { ...r, ...patch } : r)));
  return (
    <div className="stack">
      <p className="muted small-text">
        視聴者のコメントや掲示板の書き込みなど、個人ではない話し手の括弧を決めます。人物ごとの括弧は「共通の登場人物」で決めます。
        決まりは本文の執筆・校閲・「括弧を点検」で使われます。
      </p>
      {rules.map((r, i) => (
        <div key={i} className="row wrap">
          <input className="grow" value={r.who} placeholder="話し手(例:視聴者のコメント・掲示板の書き込み)" onChange={(e) => set(i, { who: e.target.value })} />
          <BracketSelect value={r.bracket} onChange={(bracket) => set(i, { bracket })} />
          <button className="small danger" onClick={() => onChange(rules.filter((_, k) => k !== i))}>
            削除
          </button>
        </div>
      ))}
      <div className="row wrap">
        <button className="small" onClick={() => onChange([...rules, { who: "", bracket: "【】" }])}>
          ＋ 決まりを追加
        </button>
        {!rules.some((r) => r.who.includes("コメント")) && (
          <button className="small" onClick={() => onChange([...rules, { who: "視聴者のコメント・掲示板の書き込み", bracket: "【】" }])}>
            ＋ 視聴者のコメント・掲示板は【】
          </button>
        )}
      </div>
    </div>
  );
}

/** 連載の名前(作品名)の入力欄。ガチャで案を出し、選んだ案を作品名にする */
function TitleField({ anthology: a, settings, onChange }: { anthology: Anthology; settings: Settings; onChange: (v: string) => void }) {
  const { run, start, stop } = useAssist(`${a.id}:titles`);
  const { busy, error } = run;
  const ideas = run.titles ?? [];
  const serial = isKakuyomu(a);

  const pull = () =>
    start({
      kind: "titles",
      opts: {
        current: a.title,
        genre: a.genre ?? "",
        world: a.world ?? "",
        keywords: a.keywords,
        note: a.note,
        cast: (a.cast ?? []).map((c) => `${c.name}(${c.role})`),
        episodes: a.episodes.filter((e) => !isUndecided(e)).map((e) => ({ title: e.title, synopsis: e.synopsis })),
      },
    });

  return (
    <div className="field">
      <span>{serial ? "連載の名前(作品名)" : "タイトル"}</span>
      <div className="row">
        <input className="grow" value={a.title} onChange={(e) => onChange(e.target.value)} />
        <button disabled={busy || !settings.model} onClick={(e) => (e.preventDefault(), pull())}>
          {busy ? "考え中…" : "🎲 ガチャで考える"}
        </button>
        {busy && <button onClick={(e) => (e.preventDefault(), stop())}>中止</button>}
      </div>
      {error && <small className="error">{error}</small>}
      {ideas.length > 0 && (
        <div className="stack">
          <small className="muted">
            ジャンル・キーワード・世界観・共通の登場人物と、概要が決まっている話から考えました。押すと作品名にします。
          </small>
          <div className="row wrap">
            {ideas.map((t) => (
              <button
                key={t}
                className={t === a.title ? "small primary" : "small"}
                onClick={(e) => {
                  e.preventDefault();
                  onChange(t);
                }}
              >
                {t}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

