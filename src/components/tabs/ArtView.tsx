import { useState } from "react";
import type { ArtImage, ArtItem, Doc, Settings } from "../../types";
import { ART_KINDS, ART_KIND_ORDER, chosenImage, emptyArt, exportArtImage } from "../../lib/art";
import { saveFile as saveToFile } from "../../lib/platform";
import { Section, SectionMenu } from "../ui";
import { ArtThumb } from "./ArtTab";
import { EurosBook } from "./EurosBook";

// 表紙・挿絵は Euros で作るので、Notos では前に作った画像を見るだけにする(作る・直す・消すはできない)。
// 画面をなくす時期は作者が決める。それまで ArtTab のコードは残しておく。

function ArtItemView(props: { doc: Doc; item: ArtItem; settings: Settings }) {
  const { doc, item } = props;
  const [zoom, setZoom] = useState<ArtImage | null>(null);
  const [message, setMessage] = useState("");
  const chosen = chosenImage(item);

  const saveFile = async (image: ArtImage) => {
    setMessage("");
    try {
      const safe = `${doc.title}_${item.title}`.replace(/[\\/:*?"<>|]/g, "_").slice(0, 80);
      const saved = await saveToFile(`${safe}.jpg`, { name: "JPEG", extensions: ["jpg"] }, () => exportArtImage(doc, item, image.file, doc.author || props.settings.author));
      if (saved) setMessage(saved);
    } catch (e) {
      setMessage(`保存に失敗しました:${e instanceof Error ? e.message : String(e)}`);
    }
  };

  return (
    <div className="entry">
      <strong>{item.title || ART_KINDS[item.kind].label}</strong>
      {(item.promptJa || item.prompt) && <p className="muted small-text">{item.promptJa || item.prompt}</p>}
      {item.images.length ? (
        <div className="row wrap">
          {item.images.map((image) => (
            <ArtThumb key={image.file} docId={doc.id} image={image} selected={image.file === chosen?.file} onClick={() => setZoom(image)} />
          ))}
        </div>
      ) : (
        <p className="muted small-text">画像はありません。</p>
      )}
      {message && <p className="muted small-text">{message}</p>}
      {zoom && (
        <div className="art-zoom" onClick={() => setZoom(null)}>
          <div className="art-zoom-body" onClick={(e) => e.stopPropagation()}>
            <ArtThumb docId={doc.id} image={zoom} selected={false} onClick={() => setZoom(null)} />
            <div className="row">
              {zoom.file === chosen?.file && <span className="muted small-text">採用した画像</span>}
              <button className="small" onClick={() => void saveFile(zoom)}>
                ファイルに保存
              </button>
              <button className="small" onClick={() => setZoom(null)}>
                閉じる
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/** 前に Notos で作った表紙・挿絵などを見るだけの画面 */
export function ArtView(props: { doc: Doc; settings: Settings; update: (id: string, mutator: (draft: Doc) => void) => Promise<void> | void }) {
  const art = props.doc.art ?? emptyArt();
  const kinds = ART_KIND_ORDER.filter((kind) => art.items.some((i) => i.kind === kind));
  const sections: [string, string][] = [
    ["art-euros", "本に入れる画像(Euros)"],
    ["art-note", "前に Notos で作った画像"],
    ...kinds.map((kind): [string, string] => [`art-${kind}`, `${ART_KINDS[kind].label}(${art.items.filter((i) => i.kind === kind).length})`]),
  ];
  return (
    <div className="info-layout">
      <SectionMenu sections={sections} />
      <div className="stack">
        <EurosBook doc={props.doc} settings={props.settings} update={props.update} />
        <Section id="art-note" title="前に Notos で作った画像">
          <p className="muted small-text">
            前に Notos で作った画像を見て、ファイルに保存できます。画像を作る・直す・消すことはできません。Euros の画像を1枚も選んでいないときだけ、ここで採用していた画像が EPUB に入ります。
          </p>
          <p className="muted small-text">前に Notos で作った画像には、どのモデルで作ったかの記録がありません。販売する本に使うかは、作った時の設定を思い出して判断してください。</p>
          {!kinds.length && <p className="muted small-text">この作品には、Notos で作った画像はありません。</p>}
        </Section>
        {kinds.map((kind) => (
          <Section key={kind} id={`art-${kind}`} title={ART_KINDS[kind].label}>
            {art.items
              .filter((i) => i.kind === kind)
              .map((item) => (
                <ArtItemView key={item.id} doc={props.doc} item={item} settings={props.settings} />
              ))}
          </Section>
        ))}
      </div>
    </div>
  );
}
