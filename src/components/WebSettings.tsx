import { useEffect, useState } from "react";
import { disable, enable, isEnabled } from "@tauri-apps/plugin-autostart";
import type { Settings } from "../types";
import { DEFAULT_WEB_PORT } from "../types";
import { Section } from "./ui";

/** 外出先のブラウザーから使うための設定(PC のアプリでだけ表示する) */
export function WebSettings(props: { settings: Settings; status: string; onChange: (s: Settings) => void }) {
  const { settings, status, onChange } = props;
  const port = settings.webPort ?? DEFAULT_WEB_PORT;
  const [draft, setDraft] = useState(String(port));
  const [auto, setAuto] = useState<boolean | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    isEnabled().then(setAuto).catch(() => undefined);
  }, []);

  const applyPort = () => {
    const n = Number(draft);
    if (Number.isInteger(n) && n >= 1024 && n <= 65535) onChange({ ...settings, webPort: n });
    else setDraft(String(port));
  };
  const toggleAuto = async (on: boolean) => {
    setError("");
    try {
      await (on ? enable() : disable());
      setAuto(await isEnabled());
    } catch (e) {
      setError(`変更できませんでした:${e instanceof Error ? e.message : String(e)}`);
    }
  };

  return (
    <Section title="外出先から使う(Web版)">
      <label className="check">
        <input type="checkbox" checked={!!settings.web} onChange={(e) => onChange({ ...settings, web: e.target.checked })} />
        iPad やスマートフォンなどのブラウザーから使えるようにする
      </label>
      {settings.web && (
        <>
          <p className={status && status !== "ok" ? "error" : "muted"}>
            {status === "ok" ? `動いています(この PC では http://localhost:${port} で開けます)` : status ? `始められませんでした:${status}` : "準備中…"}
          </p>
          <label className="field">
            <span>使う Tailscale のアカウント(Tailscale にログインしたときのメールアドレスなど。このアカウントの端末からだけ使えます)</span>
            <input value={settings.webUser ?? ""} placeholder="空欄の間は、この PC の外からは使えません" onChange={(e) => onChange({ ...settings, webUser: e.target.value })} />
          </label>
          <label className="field">
            <span>ポート(ほかのアプリと重なるときだけ変えてください)</span>
            <input type="number" min={1024} max={65535} value={draft} onChange={(e) => setDraft(e.target.value)} onBlur={applyPort} />
          </label>
        </>
      )}
      {auto !== null && (
        <label className="check">
          <input type="checkbox" checked={auto} onChange={(e) => void toggleAuto(e.target.checked)} />
          Windows にサインインしたときに Notos を起動する
        </label>
      )}
      {error && <p className="error">{error}</p>}
      <details>
        <summary>外出先からつなぐ準備(Tailscale)</summary>
        <ol className="web-steps">
          <li>この PC と、使う端末(iPad など)に Tailscale を入れ、同じアカウントでログインします。上の欄に、そのアカウントを入れます。</li>
          <li>
            この PC で、次のコマンドを1回だけ実行します。
            <pre>tailscale serve --bg {port}</pre>
            初回は、HTTPS を有効にするページの案内が出ることがあります。
          </li>
          <li>表示された「https://(PCの名前).(…).ts.net」を、端末のブラウザーで開きます。ホーム画面に追加すると、アプリのように使えます。</li>
        </ol>
        <p className="muted small-text">
          上の欄に入れたアカウントの端末からだけ使えます。インターネットに公開する「Funnel」を通した接続は、Notos が断ります。外出先から使うには、PC で Notos を開いたままにしてください(最小化してもかまいません)。
        </p>
      </details>
    </Section>
  );
}
