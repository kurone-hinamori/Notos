import { useEffect, useState, type ReactNode } from "react";
import { getVersion } from "@tauri-apps/api/app";
import type { Anthology, Doc, Settings, Story } from "./types";
import { isAnthology } from "./types";
import { duplicateAnthology as duplicateAnthologyDoc } from "./lib/anthology";

const DUPLICATE_QUESTION =
  "各話の概要(タイトル・あらすじ・登場人物)も引き継ぎますか?\n\n" +
  "[OK] 引き継ぐ(設定資料・本文は作り直します)\n" +
  "[キャンセル] 引き継がない(各話の仕込みだけ残して、ガチャ・おまかせからやり直します)";
import { loadSettings, loadSettingsFile, loadStory, persistSettings } from "./lib/storage";
import { useStoryManager, type StoryManager } from "./hooks";
import { isWeb } from "./lib/platform";
import { useWebHost } from "./web/host";
import { useRemoteSession, type Saved } from "./web/client";
import { idbStore } from "./web/store";
import { AssistContext } from "./lib/assist";
import { StoryList } from "./components/StoryList";
import { StoryDetail } from "./components/StoryDetail";
import { NewAnthology } from "./components/NewAnthology";
import { AnthologyDetail } from "./components/AnthologyDetail";
import { SettingsView } from "./components/SettingsView";
import { UpdateBanner } from "./components/Updater";

// 新しく作れるのはカクヨム連載だけ。長編と短編集は、作成済みのものを開いて読む・直すことだけできる
type View =
  | { name: "list" }
  | { name: "settings" }
  | { name: "detail"; id: string; tab?: string }
  | { name: "anthologies" }
  | { name: "anthology"; id: string }
  | { name: "serials" }
  | { name: "serial-new" }
  | { name: "serial"; id: string };

/** 作品を開く画面 */
function viewOf(doc: Doc): View {
  if (!isAnthology(doc)) return { name: "detail", id: doc.id };
  return doc.format === "kakuyomu" ? { name: "serial", id: doc.id } : { name: "anthology", id: doc.id };
}

export default isWeb ? WebApp : DesktopApp;

/** PC のアプリ。作品の保存と本文の生成はここで行い、ブラウザーからの操作も受け付ける */
function DesktopApp() {
  const [settings, setSettings] = useState<Settings>(loadSettings);
  const mgr = useStoryManager(settings);

  // 設定はファイルから読み直す(読み終わるまでは保存しない。古い値でファイルを上書きしないため)
  const [settingsReady, setSettingsReady] = useState(false);
  useEffect(() => {
    loadSettingsFile()
      .then((saved) => saved && setSettings(saved))
      .catch(() => undefined)
      .finally(() => setSettingsReady(true));
  }, []);
  useEffect(() => {
    if (settingsReady) persistSettings(settings);
  }, [settings, settingsReady]);

  // バージョンは左のメニューの一番下に出す(Boreas・Euros と同じ)
  const [version, setVersion] = useState("");
  useEffect(() => {
    getVersion()
      .then(setVersion)
      .catch(() => undefined);
  }, []);
  const webStatus = useWebHost({ mgr, settings, setSettings, version, ready: settingsReady && !!version });

  return <Workspace mgr={mgr} settings={settings} setSettings={setSettings} version={version} webStatus={webStatus} banner={<UpdateBanner />} />;
}

/** 外出先のブラウザー。一度開いた作品は、PC とつながっていなくても読める */
function WebApp() {
  const [store] = useState(() => idbStore<Saved>("notos"));
  const s = useRemoteSession(store);
  useEffect(() => {
    void navigator.serviceWorker?.register("/sw.js").catch(() => undefined);
  }, []);
  if (!s.mgr || !s.settings) {
    return (
      <div className="gacha-waiting">
        <div className="spinner" aria-hidden="true" />
        <p>PC の Notos に接続しています…</p>
        <small className="muted">つながらないときは、PC で Notos が起動しているか、Tailscale がオンになっているかを確認してください。</small>
      </div>
    );
  }
  const banner = (
    <>
      {!s.connected && (
        <div className="banner offline">
          <span className="grow">
            PC とつながっていません(つなぎ直しています)。読むことはできます。
            {(s.unsent || s.queued > 0) && `入力した内容${s.queued ? `と、頼んだ操作${s.queued}件` : ""}は、つながったら送ります。`}
          </span>
          {s.queued > 0 && (
            <button className="small" onClick={s.cancelQueued}>
              操作を取りやめる
            </button>
          )}
        </div>
      )}
      {(s.error || s.conflict) && (
        <div className="banner">
          <span className="grow">{s.error || "同じ所が PC でも変わったため、PC の内容に合わせました。直した所が残っているか確認してください。"}</span>
          <button className="small" onClick={s.dismiss}>
            閉じる
          </button>
        </div>
      )}
    </>
  );
  return <Workspace mgr={s.mgr} settings={s.settings} setSettings={s.setSettings} version={s.version} webStatus="" banner={banner} />;
}

function Workspace(props: { mgr: StoryManager; settings: Settings; setSettings: (s: Settings) => void; version: string; webStatus: string; banner: ReactNode }) {
  const { mgr, settings, setSettings, version } = props;
  // ブラウザーでは、前に読んでいた作品(PC で開いている作品)から始める
  const [view, setView] = useState<View>(() => (isWeb && mgr.doc ? viewOf(mgr.doc) : { name: "serials" }));
  const [loadError, setLoadError] = useState("");
  // 幅の狭い画面では、左のメニューを必要なときだけ出す
  const [menu, setMenu] = useState(false);

  // 本文の文字の大きさを画面全体に反映する
  useEffect(() => {
    document.documentElement.style.setProperty("--body-font-size", `${settings.bodyFontSize}px`);
  }, [settings.bodyFontSize]);

  // 開ける作品は1つなので、もう一方の画面(PC とブラウザー)で別の作品を開いたら、こちらも切り替える
  useEffect(() => {
    if (!("id" in view) || mgr.doc?.id === view.id) return;
    const { doc } = mgr;
    const next: View = doc
      ? viewOf(doc)
      : view.name === "serial"
        ? { name: "serials" }
        : view.name === "anthology"
          ? { name: "anthologies" }
          : { name: "list" };
    setView(next);
  }, [mgr.doc, view]);

  const openStory = async (id: string, tab?: string) => {
    setLoadError("");
    try {
      await mgr.open(id);
      setView({ name: "detail", id, tab });
    } catch (e) {
      setLoadError(`物語を開けませんでした:${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const openAnthology = async (id: string, serial = false) => {
    setLoadError("");
    try {
      await mgr.open(id);
      setView(serial ? { name: "serial", id } : { name: "anthology", id });
    } catch (e) {
      setLoadError(`物語を開けませんでした:${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const go = async (v: View) => {
    setMenu(false);
    // 書き込みを待つだけなので、ブラウザーで切れていても画面は移れるようにする
    if (!mgr.run.running) await mgr.close().catch(() => undefined);
    setView(v);
  };

  /**
   * カクヨム連載を複製して、複製したものを開く。元の作品は変更しない。
   * 設定は引き継ぎ、設定資料・本文は引き継がない。各話のあらすじを引き継ぐかは選べる。
   */
  const duplicateAnthology = async (id: string) => {
    setLoadError("");
    try {
      await mgr.flush();
      const a = await loadStory(id);
      if (!isAnthology(a)) return;
      const withConcepts = window.confirm(DUPLICATE_QUESTION);
      const copy = duplicateAnthologyDoc(a, withConcepts);
      await mgr.adopt(copy);
      setView(copy.format === "kakuyomu" ? { name: "serial", id: copy.id } : { name: "anthology", id: copy.id });
    } catch (e) {
      setLoadError(`複製できませんでした:${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const createAnthology = async (a: Anthology) => {
    setLoadError("");
    try {
      await mgr.adopt(a);
      setView(a.format === "kakuyomu" ? { name: "serial", id: a.id } : { name: "anthology", id: a.id });
    } catch (e) {
      setLoadError(`作成できませんでした:${e instanceof Error ? e.message : String(e)}`);
    }
  };

  /** 生成中のドキュメントを開く(サイドバーの「進捗を見る」) */
  const showRunning = () => {
    setMenu(false);
    if (mgr.anthology) void openAnthology(mgr.anthology.id, mgr.anthology.format === "kakuyomu");
    else if (mgr.story) void openStory(mgr.story.id, "production");
  };

  const noModel = !settings.model;

  /** 左のメニューの項目(Boreas・Euros と同じ形) */
  const nav = (label: string, target: View, active: boolean) => (
    <button className={`nav${active ? " active" : ""}`} onClick={() => void go(target)}>
      {label}
    </button>
  );

  return (
    <AssistContext.Provider value={mgr.assist}>
    <div className={`app${menu ? " menu-open" : ""}`}>
      <header className="top-bar">
        <button aria-label="メニュー" aria-expanded={menu} onClick={() => setMenu(!menu)}>
          ☰
        </button>
        <span className="brand">NOTOS</span>
        {mgr.run.running && <small className="running">● {mgr.run.stage || "生成中"}</small>}
      </header>
      {menu && <div className="side-shade" onClick={() => setMenu(false)} />}
      <aside className="side">
        <div className="brand">NOTOS</div>
        <small className="nav-label">カクヨム連載</small>
        {nav("連載の一覧", { name: "serials" }, view.name === "serials" || view.name === "serial")}
        {nav("新しい連載", { name: "serial-new" }, view.name === "serial-new")}
        <small className="nav-label">これまでの作品(閲覧)</small>
        {nav("長編の一覧", { name: "list" }, view.name === "list" || view.name === "detail")}
        {nav("短編集の一覧", { name: "anthologies" }, view.name === "anthologies" || view.name === "anthology")}
        {mgr.run.running && (
          <div className="side-run">
            <div className="running">● 生成中</div>
            <small>{mgr.run.stage}</small>
            {view.name !== "detail" && view.name !== "anthology" && view.name !== "serial" && mgr.doc && (
              <button className="small" onClick={showRunning}>
                進捗を見る
              </button>
            )}
          </div>
        )}
        <div className="spacer" />
        {nav("設定", { name: "settings" }, view.name === "settings")}
        {version && <div className="version">v{version}</div>}
      </aside>

      <main className="main">
        {props.banner}
        {noModel && view.name !== "settings" && (
          <p className="notice">
            使用するモデルが未選択です。<button className="link" onClick={() => void go({ name: "settings" })}>設定画面</button>で選択してください。
          </p>
        )}
        {loadError && <p className="error">{loadError}</p>}
        {view.name === "anthologies" && (
          <StoryList onDelete={mgr.remove} key="anthology" kind="anthology" onOpen={(id) => void openAnthology(id)} />
        )}
        {view.name === "serials" && (
          <StoryList onDelete={mgr.remove} onDuplicate={(id) => void duplicateAnthology(id)} key="serial" kind="serial" onOpen={(id) => void openAnthology(id, true)} onNew={() => void go({ name: "serial-new" })} />
        )}
        {view.name === "serial-new" && <NewAnthology key="serial" serial settings={settings} onCreate={createAnthology} />}
        {(view.name === "anthology" || view.name === "serial") && mgr.anthology && mgr.anthology.id === view.id && (
          <AnthologyDetail
            key={mgr.anthology.id}
            anthology={mgr.anthology}
            settings={settings}
            run={mgr.run}
            mutate={(m) => mgr.mutate((d) => m(d as Anthology))}
            start={(t, episode) => void mgr.start(t, episode)}
            execute={(jobs) => void mgr.execute(jobs)}
            stop={mgr.stop}
            art={mgr.art}
            gacha={mgr.gacha}
            onBack={() => void go({ name: view.name === "serial" ? "serials" : "anthologies" })}
            onDuplicate={view.name === "serial" ? () => void duplicateAnthology(mgr.anthology!.id) : undefined}
          />
        )}
        {view.name === "list" && <StoryList onDelete={mgr.remove} key="novel" kind="novel" onOpen={(id, tab) => void openStory(id, tab)} />}
        {view.name === "settings" && <SettingsView settings={settings} generating={mgr.run.running} webStatus={props.webStatus} version={version} onChange={setSettings} />}
        {view.name === "detail" && mgr.story && mgr.story.id === view.id && (
          <StoryDetail
            key={mgr.story.id}
            story={mgr.story}
            settings={settings}
            run={mgr.run}
            initialTab={view.tab}
            mutate={(m) => mgr.mutate((d) => m(d as Story))}
            start={(t) => void mgr.start(t)}
            stop={mgr.stop}
            art={mgr.art}
            onBack={() => void go({ name: "list" })}
          />
        )}
      </main>
    </div>
    </AssistContext.Provider>
  );
}
