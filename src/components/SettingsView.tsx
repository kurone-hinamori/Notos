import { useEffect, useRef, useState } from "react";
import { check } from "@tauri-apps/plugin-updater";
import type { ImageEngine, ImageFiles, Settings } from "../types";
import { ComfyMaintenance, ENGINE_LABEL, autoFile, comfyFileLists } from "../lib/comfy";
import { listModels } from "../lib/ollama";
import { installUpdate } from "../lib/updater";
import { isWeb } from "../lib/platform";
import { WebSettings } from "./WebSettings";
import { Field } from "./ui";
import { NUMBER_STYLE_LABEL, type NumberStyle } from "../lib/numbers";

const ENGINE_NOTE: Record<ImageEngine, string> = {
  moss: "枠(人物・文字の位置)をそのまま使えます。シートの画像の参照は、画像ごとに選んだときだけ行います(参照に使う LoRA はライセンスが確認できていないため、販売する本の画像では使わないでください)。",
  minimax_h3:
    "【販売する本には使えません】ライセンスで、米国・EU・英国・韓国で生成した画像を配布することが禁じられています(Kindle は世界中で販売するため)。MiniMax の商用ライセンスを得るまでは、試しに使うだけにしてください。約4MPで描いて仕上がりの大きさに縮めます。シートの画像はそのまま参照できます。枠は位置を文章で伝えるので、MOSS-Image ほど正確ではありません。ネガティブプロンプトは効きません。",
};

const FILE_LABEL: Record<keyof Required<ImageFiles>, string> = { unet: "拡散モデル(diffusion_models)", clip: "テキストエンコーダー(text_encoders)", vae: "VAE(vae)" };

/** 画像生成のモデルと、ComfyUI のファイルを選ぶ */
function ImageModelSettings(props: { settings: Settings; onChange: (s: Settings) => void }) {
  const { settings, onChange } = props;
  const engine = settings.imageEngine ?? "moss";
  const own = settings.imageFiles?.[engine] ?? {};
  const [lists, setLists] = useState<Record<keyof Required<ImageFiles>, string[]> | null>(null);
  const [error, setError] = useState("");

  // メンテナンス中だったときは、知らせてきた時間が過ぎたら読み直す(画面を閉じたら取りやめる)
  const retry = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(retry.current), []);
  const load = async () => {
    window.clearTimeout(retry.current);
    setError("");
    try {
      setLists(await comfyFileLists(settings));
    } catch (e) {
      setLists(null);
      if (e instanceof ComfyMaintenance) {
        setError(`${e.message}。約${Math.ceil(e.retryAfter / 60)}分後に自動で読み直します。`);
        retry.current = window.setTimeout(() => void load(), e.retryAfter * 1000);
      } else setError(`ComfyUI に接続できません(${settings.comfyUrl})。起動してから「ファイルの一覧を更新」を押してください。`);
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings.comfyUrl]);

  const setFile = (k: keyof Required<ImageFiles>, v: string) =>
    onChange({ ...settings, imageFiles: { ...settings.imageFiles, [engine]: { ...own, [k]: v || undefined } } });

  return (
    <div className="stack">
      <label className="field">
        <span>画像生成のモデル</span>
        <select value={engine} onChange={(e) => onChange({ ...settings, imageEngine: e.target.value as ImageEngine })}>
          {(Object.keys(ENGINE_LABEL) as ImageEngine[]).map((k) => (
            <option key={k} value={k}>
              {ENGINE_LABEL[k]}
            </option>
          ))}
        </select>
        <small className={engine === "minimax_h3" ? "error" : "muted"}>{ENGINE_NOTE[engine]}</small>
      </label>
      <label className="field">
        <span>表紙などを大きくする方法(MOSS-Image)</span>
        <select value={settings.imageUpscale ?? "model"} onChange={(e) => onChange({ ...settings, imageUpscale: e.target.value as Settings["imageUpscale"] })}>
          <option value="model">拡大用のモデル(Real-ESRGAN)。なければそのまま拡大</option>
          <option value="refine">MOSS-Image で細部を描き直す(時間が少し延びます)</option>
          <option value="plain">そのまま拡大する</option>
        </select>
        <small className="muted">拡大用のモデルは、商用で使えるもの(Real-ESRGAN)だけを使います。</small>
      </label>
      {(["unet", "clip", "vae"] as const).map((k) => {
        const list = lists?.[k] ?? [];
        const auto = lists ? autoFile(engine, k, list) : undefined;
        return (
          <label key={k} className="field">
            <span>{FILE_LABEL[k]}</span>
            <select value={own[k] ?? ""} onChange={(e) => setFile(k, e.target.value)}>
              <option value="">自動{lists ? `(${auto ?? "見つかりません"})` : ""}</option>
              {own[k] && !list.includes(own[k]!) && <option value={own[k]}>{own[k]}(ComfyUI にありません)</option>}
              {list.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          </label>
        );
      })}
      <div className="row wrap">
        <button className="small" onClick={() => void load()}>
          ファイルの一覧を更新
        </button>
        {error && <span className="error small-text">{error}</span>}
      </div>
      <small className="muted">ファイルは ComfyUI の models フォルダーにあるものから選べます。「ファイルの一覧を更新」を押すと、つながるかも確かめられます。</small>
    </div>
  );
}

export function SettingsView(props: { settings: Settings; generating: boolean; webStatus: string; version: string; onChange: (s: Settings) => void }) {
  const { settings, onChange, version } = props;
  const [models, setModels] = useState<string[]>([]);
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const [updateMsg, setUpdateMsg] = useState("");
  const [updating, setUpdating] = useState(false);

  const refresh = async () => {
    setStatus({ ok: true, text: "接続を確認中…" });
    try {
      const list = await listModels(settings);
      setModels(list);
      setStatus({ ok: true, text: `接続できました(モデル ${list.length} 件)` });
      if (!settings.model && list.length) onChange({ ...settings, model: list[0] });
    } catch (e) {
      setModels([]);
      setStatus({ ok: false, text: `接続できません。Ollama が起動しているか確認してください。(${e instanceof Error ? e.message : e})` });
    }
  };

  useEffect(() => {
    void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** 更新を確認し、新しい版があればそのままインストールして再起動する。 */
  const checkUpdate = async () => {
    setUpdating(true);
    setUpdateMsg("確認中…");
    try {
      const u = await check();
      if (!u) {
        setUpdateMsg("最新版です");
        return;
      }
      if (props.generating) {
        setUpdateMsg(`新しいバージョン ${u.version} があります。物語の生成中は再起動できないため、生成を止めてからもう一度お試しください。`);
        return;
      }
      setUpdateMsg(`新しいバージョン ${u.version} をダウンロード中… 0%`);
      await installUpdate(u, (p) => setUpdateMsg(`新しいバージョン ${u.version} をダウンロード中… ${p}%`));
      setUpdateMsg("更新しました。再起動します…");
    } catch (e) {
      setUpdateMsg(`更新できませんでした:${e instanceof Error ? e.message : e}`);
    } finally {
      setUpdating(false);
    }
  };

  return (
    <div className="page narrow">
      <header className="page-head">
        <h2>設定</h2>
      </header>
      {!isWeb && <section className="card">
        <h3>画像生成(ComfyUI)</h3>
        <Field label="ComfyUI の URL" value={settings.comfyUrl} onChange={(v) => onChange({ ...settings, comfyUrl: v })} />
        <ImageModelSettings settings={settings} onChange={onChange} />
      </section>}
      <section className="card">
        <h3>ローカルLLM(Ollama)</h3>
        {!isWeb && <Field label="Ollama の URL" value={settings.ollamaUrl} onChange={(v) => onChange({ ...settings, ollamaUrl: v })} />}
        <div className="row">
          <button onClick={() => void refresh()}>接続確認・モデル一覧を更新</button>
          {status && <span className={status.ok ? "muted" : "error"}>{status.text}</span>}
        </div>
        <label className="field">
          <span>使用するモデル</span>
          <select value={settings.model} onChange={(e) => onChange({ ...settings, model: e.target.value })}>
            {!models.includes(settings.model) && <option value={settings.model}>{settings.model || "(未選択)"}</option>}
            {models.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>温度(創造性):{settings.temperature.toFixed(2)}</span>
          <input type="range" min={0.2} max={1.2} step={0.05} value={settings.temperature} onChange={(e) => onChange({ ...settings, temperature: Number(e.target.value) })} />
        </label>
        <label className="field">
          <span>コンテキスト長(num_ctx)</span>
          <select value={settings.numCtx} onChange={(e) => onChange({ ...settings, numCtx: Number(e.target.value) })}>
            {[8192, 16384, 32768, 65536].map((n) => (
              <option key={n} value={n}>
                {n.toLocaleString()}
              </option>
            ))}
          </select>
          <small className="muted">大きいほど設定資料や前章の要約を多く参照できますが、メモリを消費します。</small>
        </label>
      </section>
      <section className="card">
        <h3>校閲</h3>
        <label className="field">
          <span>数字の表記</span>
          <select
            value={settings.numberStyle ?? "kanji"}
            onChange={(e) => onChange({ ...settings, numberStyle: e.target.value as NumberStyle })}
          >
            {(Object.keys(NUMBER_STYLE_LABEL) as NumberStyle[]).map((k) => (
              <option key={k} value={k}>
                {NUMBER_STYLE_LABEL[k]}
              </option>
            ))}
          </select>
        </label>
        <small className="muted">
          校閲のときに、「3000円」と「三千円」のような表記の混在を統一します。漢数字では「3000円・三千円 → 三〇〇〇円」「1000000円 → 百万円」「2024年 → 二〇二四年」「17歳 → 十七歳」(100以上は1字ずつ、万・億で割り切れる数は単位を使う)、
          算用数字では「三千円 → 3000円」のようにします。算用数字にする場合も、「一人」「三日月」「一瞬」「十分な」のような語や10未満の数はそのまま残します。
          英字と組み合わさった語(MP3 など)と、使ってほしいセリフの中は変えません。「本文」タブの「この章の数字を統一」でも実行できます。
        </small>
      </section>
      <section className="card">
        <h3>表示</h3>
        <label className="field">
          <span>本文の文字の大きさ:{settings.bodyFontSize}px</span>
          <input
            type="range"
            min={12}
            max={28}
            step={1}
            value={settings.bodyFontSize}
            onChange={(e) => onChange({ ...settings, bodyFontSize: Number(e.target.value) })}
          />
        </label>
        <p className="font-preview" style={{ fontSize: settings.bodyFontSize }}>
          「それでも、私は行くよ」
          <br />
          彼女はそう言って、雨の上がった通りへ歩き出した。
        </p>
        <small className="muted">「本文」タブの入力欄と、生成中のプレビューに反映されます(EPUB の文字の大きさは、読むアプリ側で調整してください)。</small>
        <div className="row">
          <button className="small" disabled={settings.bodyFontSize === 15} onClick={() => onChange({ ...settings, bodyFontSize: 15 })}>
            標準(15px)に戻す
          </button>
        </div>
      </section>
      <section className="card">
        <h3>著者</h3>
        <Field label="筆名(EPUB の著者名になります)" value={settings.author} onChange={(v) => onChange({ ...settings, author: v })} />
      </section>
      {!isWeb && <WebSettings settings={settings} status={props.webStatus} onChange={onChange} />}
      <section className="card">
        <h3>アプリについて</h3>
        <p className="muted">Notos {version && `v${version}`}</p>
        {!isWeb && <div className="row">
          <button disabled={updating} onClick={() => void checkUpdate()}>
            更新を確認してインストール
          </button>
          <span className="muted">{updateMsg}</span>
        </div>}
      </section>
    </div>
  );
}
