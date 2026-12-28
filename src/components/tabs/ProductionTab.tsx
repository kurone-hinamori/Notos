import type { Story } from "../../types";
import type { RunState } from "../../hooks";
import type { Task } from "../../lib/pipeline";
import { isUnchecked, sceneProofreadOf } from "../../lib/issues";
import type { Mutate } from "../StoryDetail";
import { storyChars } from "../../lib/text";
import { Section } from "../ui";

function NumberField(props: { label: string; value: number; min: number; max: number; step?: number; disabled?: boolean; onChange: (n: number) => void }) {
  return (
    <label className="field">
      <span>{props.label}</span>
      <input
        type="number"
        value={props.value}
        min={props.min}
        max={props.max}
        step={props.step ?? 1}
        disabled={props.disabled}
        onChange={(e) => props.onChange(Math.min(props.max, Math.max(props.min, Number(e.target.value) || props.min)))}
      />
    </label>
  );
}

export function ProductionTab(props: {
  story: Story;
  run: RunState;
  mutate: Mutate;
  start: (t: Task) => void;
  stop: () => void;
  disabled: boolean;
}) {
  const { story, run, mutate } = props;
  const running = run.running && run.storyId === story.id;
  const mine = run.storyId === story.id;
  const { plan } = story;
  const total = plan.chapters * plan.scenes * plan.charsPerScene;
  const written = story.chapters.filter((c) => c.sceneDone >= c.beats.length && c.beats.length > 0).length;
  const proofread = story.chapters.filter((c) => c.proofread).length;
  const hasStarted = story.bible.generated || story.chapters.length > 0;
  const locked = running || props.disabled;
  const short = story.form === "short";

  // 短編集・連載の話は1章だけなので、構成・執筆・校閲を場面の数で数える
  const sceneCount = story.chapters.reduce((n, c) => n + c.beats.length, 0);
  const scenesWritten = story.chapters.reduce((n, c) => n + Math.min(c.sceneDone, c.beats.length), 0);
  const scenesProofread = story.chapters.reduce((n, c) => n + sceneProofreadOf(c).slice(0, c.beats.length).filter(Boolean).length, 0);
  // 校閲は済んでも、決まり事を点検できていない所が残っていれば、済みにしない
  const unchecked = story.chapters.reduce((n, c) => n + c.issues.filter(isUnchecked).length, 0);
  const uncheckedNote = unchecked ? `(決まり事の点検が${unchecked}か所残っています)` : "";
  const steps: [string, boolean, string][] = short
    ? [
        ["設定資料", story.bible.generated, story.bible.generated ? "作成済み" : "未作成"],
        ["場面構成", sceneCount > 0, sceneCount ? `${sceneCount}場面` : "未作成"],
        ["本文の執筆", sceneCount > 0 && scenesWritten === sceneCount, sceneCount ? `${scenesWritten}/${sceneCount}場面` : "-"],
        ["校閲・整合性チェック", sceneCount > 0 && scenesProofread === sceneCount && !unchecked, sceneCount ? `${scenesProofread}/${sceneCount}場面${uncheckedNote}` : "-"],
      ]
    : [
        ["設定資料", story.bible.generated, story.bible.generated ? "作成済み" : "未作成"],
        ["章構成", story.chapters.length > 0, story.chapters.length ? `${story.chapters.length}章` : "未作成"],
        ["本文の執筆", story.chapters.length > 0 && written === story.chapters.length, story.chapters.length ? `${written}/${story.chapters.length}章` : "-"],
        ["校閲・整合性チェック", story.chapters.length > 0 && proofread === story.chapters.length && !unchecked, story.chapters.length ? `${proofread}/${story.chapters.length}章${uncheckedNote}` : "-"],
      ];
  const outlineName = short ? "場面構成" : "章構成";
  const unit = short ? "場面" : "章";

  return (
    <div className="stack">
      <Section title={short ? "この話の規模" : "本の規模"}>
        <div className="three-col">
          {!short && (
            <NumberField label="章の数" value={plan.chapters} min={3} max={30} disabled={locked} onChange={(n) => mutate((s) => void (s.plan.chapters = n))} />
          )}
          <NumberField label={short ? "場面数" : "1章あたりの場面数"} value={plan.scenes} min={2} max={8} disabled={locked} onChange={(n) => mutate((s) => void (s.plan.scenes = n))} />
          <NumberField label="1場面の文字数(目安)" value={plan.charsPerScene} min={600} max={4000} step={100} disabled={locked} onChange={(n) => mutate((s) => void (s.plan.charsPerScene = n))} />
        </div>
        {short ? (
          <p className="muted">
            目標の長さ:約 {total.toLocaleString()} 字(1話完結)。現在 {storyChars(story).toLocaleString()} 字。
            場面数は、次に場面構成を作成(作り直し)するときに反映されます。
          </p>
        ) : (
          <p className="muted">
            目標の長さ:約 {total.toLocaleString()} 字(文庫本1冊は約8〜10万字)。現在 {storyChars(story).toLocaleString()} 字。
            章の数と場面数は、次に章構成を作成(作り直し)するときに反映されます。
          </p>
        )}
      </Section>

      <Section
        title="自動執筆"
        actions={
          running ? (
            <button className="danger" onClick={props.stop}>
              ■ 停止
            </button>
          ) : (
            <button className="primary" disabled={props.disabled} onClick={() => props.start({ kind: "all" })}>
              {story.status === "done" ? "▶ 未処理の工程を実行" : hasStarted ? "▶ 続きから再開" : "▶ 本文の作成を始める"}
            </button>
          )
        }
      >
        <ol className="steps">
          {steps.map(([label, ok, note]) => (
            <li key={label} className={ok ? "ok" : ""}>
              <span className="mark">{ok ? "✔" : "○"}</span>
              <span>{label}</span>
              <span className="muted small-text">{note}</span>
            </li>
          ))}
        </ol>
        <p className="muted small-text">
          {short
            ? "設定資料 → 場面構成 → 場面ごとの執筆 → 設定資料への反映 → 場面ごとの校閲・整合性チェックの順に進みます。この話の設定資料だけを参照するので、他の話の内容には影響されません。途中で停止しても、続きから再開できます。"
            : "設定資料 → 章構成 → 場面ごとの執筆(章ごとに設定資料へ反映)→ 校閲・整合性チェックの順に進みます。1冊分の生成には長い時間がかかります。途中で停止しても、進捗は保存され続きから再開できます。"}
        </p>

        {mine && run.error && <p className="error">エラー:{run.error}</p>}
        {mine && running && (
          <div className="live">
            <div className="running">● {run.stage}</div>
            <pre className="stream">{run.stream.slice(-1200)}</pre>
          </div>
        )}
        {mine && run.logs.length > 0 && (
          <details open>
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

      <Section title="個別の操作">
        <div className="row wrap">
          <button disabled={locked} onClick={() => confirmThen(story.bible.generated, "設定資料を作り直します(手動の編集内容は失われます)。", () => props.start({ kind: "bible" }))}>
            設定資料を{story.bible.generated ? "作り直す" : "作成"}
          </button>
          <button
            disabled={locked || !story.bible.generated}
            onClick={() => confirmThen(story.chapters.length > 0, `${outlineName}を作り直します。今の本文は「1つ前」として残り、後で戻せます(残るのは1つ前だけです)。`, () => props.start({ kind: "outline" }))}
          >
            {outlineName}を{story.chapters.length ? "作り直す" : "作成"}
          </button>
          <button disabled={locked || (short ? scenesWritten === 0 : written === 0)} onClick={() => props.start({ kind: "proofread", index: "all" })}>
            全{unit}を校閲し直す
          </button>
          <button
            disabled={locked || (short ? scenesWritten === 0 : written === 0)}
            title="漢数字と算用数字の混在を、設定画面の「数字の表記」に合わせて統一します(すぐ終わります)"
            onClick={() => props.start({ kind: "numbers", index: "all" })}
          >
            全{unit}の数字を統一
          </button>
        </div>
        <p className="muted small-text">{unit}ごとの再生成・校閲は「本文」タブから行えます。</p>
      </Section>
    </div>
  );
}

function confirmThen(needed: boolean, message: string, run: () => void) {
  if (!needed || window.confirm(message)) run();
}
