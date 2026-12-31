import { useState } from "react";
import type { Doc } from "../../types";
import { bookArtOf, exportArtImage } from "../../lib/art";
import { buildEpub, requireTitle, type Book } from "../../lib/epub";
import { hasBookImages } from "../../lib/euros";
import { eurosBookArt } from "../../lib/eurosBook";
import { saveFile } from "../../lib/platform";
import { Field, Section } from "../ui";

/** 縦書き EPUB の出力画面(長編・短編集で共用)。 */
export function ExportTab(props: {
  title: string;
  /** 題名を入力する場所(題名が空のときに案内する) */
  titlePlace: string;
  /** この本に設定した著者名(空なら defaultAuthor を使う) */
  author: string;
  defaultAuthor: string;
  onAuthor: (v: string) => void;
  hasBody: boolean;
  /** 短編集の場合の補足説明 */
  note?: string;
  makeBook: (author: string, includeBible: boolean) => Book;
  /** 「表紙・挿絵」タブで採用した画像を本に入れるために使う */
  doc: Doc;
}) {
  const [includeBible, setIncludeBible] = useState(false);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  const exportEpub = async () => {
    setMessage("");
    setBusy(true);
    try {
      // 保存先を選ぶ前に止める(すでにあるファイルを選んでも、書き換えないように)
      requireTitle(props.title, props.titlePlace);
      const safe = props.title.replace(/[\\/:*?"<>|]/g, "_").slice(0, 80) || "notos";
      const author = props.author || props.defaultAuthor;
      const items = props.doc.art?.items ?? [];
      // Euros の画像を選んでいれば、それだけを使う(前に Notos で作った画像は使わない)
      const euros = hasBookImages(props.doc.bookImages) ? await eurosBookArt(props.doc, props.title, author) : null;
      if (euros?.cautions.length && !window.confirm(`次の点を確かめてから出力してください。このまま出力しますか?\n\n${euros.cautions.join("\n")}`)) return;
      const saved = await saveFile(`${safe}.epub`, { name: "EPUB", extensions: ["epub"] }, () =>
        euros
          ? buildEpub(props.makeBook(author, includeBible), euros.art, euros.load)
          : buildEpub(props.makeBook(author, includeBible), bookArtOf(props.doc.art), (file) =>
              exportArtImage(props.doc, items.find((i) => i.images.some((x) => x.file === file)), file, author),
            ),
      );
      if (saved) setMessage(saved);
    } catch (e) {
      setMessage(`出力に失敗しました:${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="stack">
      <Section title="縦書きEPUBの出力">
        <p className="muted">縦書き・右開き(右から左へ読み進める)のEPUB 3 を出力します。章ごとに目次が付きます。「表紙・挿絵」タブで選んだ Euros の表紙・口絵・章扉・挿絵が入ります(Euros の画像を1枚も選んでいなければ、前に Notos で作って採用していた画像が入ります)。</p>
        {props.note && <p className="muted">{props.note}</p>}
        <Field
          label="著者名(空欄の場合は設定画面の筆名)"
          value={props.author}
          placeholder={props.defaultAuthor || "Notos"}
          onChange={props.onAuthor}
        />
        <label className="check">
          <input type="checkbox" checked={includeBible} onChange={(e) => setIncludeBible(e.target.checked)} />
          巻末に設定資料(登場人物・地名・品物)を付ける
        </label>
        <div className="row">
          <button className="primary" disabled={!props.hasBody || busy} onClick={() => void exportEpub()}>
            {busy ? "出力中…" : "EPUBとして保存"}
          </button>
          {!props.hasBody && <span className="muted">本文がまだありません。</span>}
        </div>
        {message && <p className={message.startsWith("出力に失敗") ? "error" : "muted"} style={{ whiteSpace: "pre-line" }}>{message}</p>}
      </Section>
    </div>
  );
}
