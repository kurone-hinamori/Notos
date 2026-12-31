import { useCallback, useEffect, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { BookImages, Doc, EurosRef, Settings } from "../../types";
import { artPlaces } from "../../lib/art";
import { blockers, candidates, cautions, emptyBookImages, findImage, isSpread, PURPOSE_LABEL, type Candidate, type EurosLibrary, type Slot } from "../../lib/euros";
import { eurosImage, eurosLibrary } from "../../lib/storage";
import { Section } from "../ui";

// 本に入れる表紙・口絵・章扉・挿絵を、Euros の作品の画像から選ぶ。
// 候補に出すのは、用途が合い、Euros で「販売に使える」と印が付いた画像だけ。

/** lib は一覧を読み直したことを知るために受け取る(読めなかった画像だけ、読み直したときにもう一度読む) */
function EurosThumb(props: { artworkId: string; file: string; lib: EurosLibrary | null; onClick: () => void; title?: string; needImage?: boolean }) {
  const [url, setUrl] = useState("");
  const [failed, setFailed] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let alive = true;
    let made = "";
    setUrl("");
    setFailed("");
    void eurosImage(props.artworkId, props.file)
      .then((bytes) => {
        if (!alive) return;
        made = URL.createObjectURL(new Blob([bytes as BlobPart], { type: "image/png" }));
        setUrl(made);
      })
      .catch((e) => alive && setFailed(e instanceof Error ? e.message : String(e)));
    return () => {
      alive = false;
      if (made) URL.revokeObjectURL(made);
    };
  }, [props.artworkId, props.file, attempt]);
  useEffect(() => {
    if (failed) setAttempt((n) => n + 1);
  }, [props.lib]);
  // 読めない画像は選べないようにする。disabled にすると読めない理由(title)が出ないことがあるので、押しても何もしない形にする
  const blocked = !!failed && !!props.needImage;
  return (
    <button className="art-thumb" onClick={blocked ? undefined : props.onClick} aria-disabled={blocked} style={blocked ? { cursor: "not-allowed" } : undefined} title={failed || props.title}>
      {url && !failed ? <img src={url} alt="" onError={() => setFailed("画像を表示できませんでした")} /> : <span className="muted small-text">{failed ? "読めません" : "読み込み中"}</span>}
    </button>
  );
}

/** 見開きの画像の印(題名の後に置く。印の途中では折り返さない) */
const SpreadMark = () => (
  <>
    {" "}
    <span className="badge badge-done" style={{ display: "inline-block" }}>
      見開き
    </span>
  </>
);

const sameRef = (a: EurosRef | undefined, b: EurosRef) => !!a && a.artworkId === b.artworkId && a.imageId === b.imageId;

/** Notos に戻った知らせをまとめるために待つ時間(ミリ秒) */
const BACK_WAIT = 200;

type Picking = { slot: Slot; place?: string; scene?: number };

export function EurosBook(props: { doc: Doc; settings: Settings; update: (id: string, mutator: (draft: Doc) => void) => Promise<void> | void }) {
  const { doc } = props;
  const [lib, setLib] = useState<EurosLibrary | null>(null);
  const [error, setError] = useState("");
  const [picking, setPicking] = useState<Picking | null>(null);
  // 選ぶ画面で一覧を読み直している間は true(前の一覧の候補を出さない)
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState("");
  const [zoom, setZoom] = useState<EurosRef | null>(null);
  const [sceneOf, setSceneOf] = useState<Record<string, number>>({});
  const chosen = doc.bookImages ?? emptyBookImages();
  const places = artPlaces(doc);
  const author = doc.author || props.settings.author;

  // 続けて読んだとき、先に頼んだ古い結果で上書きしないための番号
  const loadNo = useRef(0);
  // Notos に戻ったときの読み直しの待ち
  const backTimer = useRef<number | undefined>(undefined);
  /** 一覧を読み直す。読めなければ理由を出して null を返す */
  const reload = useCallback(async (): Promise<EurosLibrary | null> => {
    // これから読むので、待っている読み直しはいらない
    window.clearTimeout(backTimer.current);
    const no = ++loadNo.current;
    try {
      const l = await eurosLibrary();
      if (no === loadNo.current) {
        setLib(l);
        setError("");
      }
      return l;
    } catch (e) {
      if (no === loadNo.current) setError(`Euros のライブラリを読めませんでした:${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  }, []);
  // この画面を開いたまま Euros で描き直すと、前の一覧の画像はもうないことがある。Notos に戻ったときに読み直す。
  // 戻り方によって届く知らせが違うことがあるので、画面とウィンドウの両方で受け、
  // 1回戻ったときに続けて届く知らせは、少し待って1回の読み直しにまとめる
  useEffect(() => {
    let alive = true;
    void reload();
    const back = () => {
      if (!alive) return;
      window.clearTimeout(backTimer.current);
      backTimer.current = window.setTimeout(() => void reload(), BACK_WAIT);
    };
    const shown = () => document.visibilityState === "visible" && back();
    window.addEventListener("focus", back);
    document.addEventListener("visibilitychange", shown);
    // onFocusChanged は解除の失敗を返さないので、同じ知らせを直接受ける
    const unlisten = getCurrentWindow().listen("tauri://focus", back);
    unlisten.catch((e) => console.error("ウィンドウに戻った知らせを受け取れません", e));
    return () => {
      alive = false;
      window.clearTimeout(backTimer.current);
      window.removeEventListener("focus", back);
      document.removeEventListener("visibilitychange", shown);
      // 登録の失敗は上で記録しているので、ここでは解除の失敗だけを記録する
      void unlisten.then(
        (stop) => Promise.resolve().then(stop).catch((e) => console.error("ウィンドウに戻った知らせを解除できません", e)),
        () => undefined,
      );
    };
  }, [reload]);

  // いま開いている選ぶ画面。読み終わるのを待つ間に閉じたか、開き直したかを見分ける
  const open = useRef<Picking | null>(null);
  // 選ぶ直前の確認をしている選ぶ画面。checking の間は「読み直す」を押せない
  const choosing = useRef<Picking | null>(null);
  const [checking, setChecking] = useState(false);
  useEffect(() => () => void (open.current = null), []);
  const close = () => {
    open.current = null;
    choosing.current = null;
    setChecking(false);
    setPicking(null);
  };
  /** 選ぶ画面を開く。読み直しが終わるまで候補を出さない */
  const pick = async (target: Picking) => {
    // 同じ場所を読み直したときも、前の確認の続きと区別できるように、毎回新しく作る
    const p = { ...target };
    open.current = p;
    choosing.current = null;
    setChecking(false);
    setNotice("");
    setLoading(true);
    setPicking(p);
    await reload();
    if (open.current === p) setLoading(false);
  };

  const edit = (m: (b: BookImages) => void) =>
    void props.update(doc.id, (d) => {
      d.bookImages ??= emptyBookImages();
      m(d.bookImages);
    });

  const choose = async (c: Candidate) => {
    if (!picking || choosing.current === picking) return;
    choosing.current = picking;
    setChecking(true);
    setNotice("");
    // 候補を出したあとで Euros から消えていることがあるので、選ぶ直前にもう一度確かめる
    const now = await reload();
    if (open.current !== picking) return;
    choosing.current = null;
    setChecking(false);
    if (!now) return setNotice("画像がまだあるかを確かめられなかったので、選びませんでした。「読み直す」を押してから選んでください。");
    // 今もライブラリが見つからない間は、その理由だけを出す(下の noticeShown)
    if (!now.found) return setNotice("Euros のライブラリが見つからなかったので、選びませんでした。もう一度選んでください。");
    if (!candidates(now.artworks, picking.slot, doc.id).some((x) => x.artwork.id === c.artwork.id && x.image.id === c.image.id))
      return setNotice("その画像は Euros で消されたか、使えなくなったので、選びませんでした。");
    const ref = { artworkId: c.artwork.id, imageId: c.image.id };
    const { slot, place, scene } = picking;
    edit((b) => {
      if (slot === "cover") b.cover = ref;
      if (slot === "front" && !b.front.some((r) => sameRef(r, ref))) b.front.push(ref);
      if (slot === "head" && place) b.heads[place] = ref;
      if (slot === "scene" && place) {
        const list = (b.scenes[place] ??= []);
        list.push({ scene: scene ?? 0, ref });
        list.sort((x, y) => x.scene - y.scene);
      }
    });
    close();
  };

  /** 選んだ画像の表示(本に入れられない理由・確かめてほしいことも出す) */
  const choice = (ref: EurosRef, slot: Slot, remove: () => void, label?: string) => {
    const c = lib ? findImage(lib.artworks, ref) : undefined;
    const stop = lib ? blockers(c, slot) : [];
    const notes = c ? cautions(c, slot, doc.title, author) : [];
    return (
      <div className="row wrap" key={`${slot}-${ref.artworkId}-${ref.imageId}-${label ?? ""}`}>
        {c ? <EurosThumb artworkId={c.artwork.id} file={c.image.file} lib={lib} onClick={() => setZoom(ref)} /> : <div className="art-thumb muted small-text">なし</div>}
        <div className="stack grow">
          {label && <strong>{label}</strong>}
          {c && (
            <span className="small-text">
              {c.artwork.title || "(題名なし)"} / {c.image.width}×{c.image.height}
              {isSpread(c.image) && <SpreadMark />}
            </span>
          )}
          {stop.map((p) => (
            <span key={p} className="error small-text">
              {p}
            </span>
          ))}
          {notes.map((p) => (
            <span key={p} className="muted small-text">
              {p}
            </span>
          ))}
          {slot === "cover" && c && <span className="muted small-text">絵の中の題名と著者名の字が正しいか、目で確かめてください。</span>}
          <div className="row">
            <button className="small" onClick={remove}>
              外す
            </button>
          </div>
        </div>
      </div>
    );
  };

  // 一覧を読めない・ライブラリがない理由(選ぶ画面の中にも出す)
  const problem = error || (lib && !lib.found ? `Euros のライブラリが見つかりません(${lib.library})` : "");
  // ライブラリが見つからないと出している間は、選ばなかった説明を重ねない。見つかるように戻ったら説明を出す
  const noticeShown = !error && lib && !lib.found ? "" : notice;
  // 拡大表示も今の一覧から引き直す(開いている間に Euros で消されたら、そう出す)
  const zoomed = zoom && lib ? findImage(lib.artworks, zoom) : undefined;
  const list = picking && lib ? candidates(lib.artworks, picking.slot, doc.id) : [];
  const usableCount = lib ? new Set(["cover", "front", "head", "scene"].flatMap((s) => candidates(lib.artworks, s as Slot, doc.id).map((c) => c.image.id))).size : 0;

  return (
    <Section id="art-euros" title="本に入れる画像(Euros)">
      <p className="muted small-text">
        表紙・口絵・章扉・挿絵は Euros で作り、ここで選びます。候補に出るのは、Euros で用途を決めた作品のうち「販売に使える」と印が付いた画像だけです。挿絵は白黒にして本に入れます。Euros の画像を1枚でも選ぶと、EPUB には選んだ Euros の画像だけが入ります。
      </p>
      <div className="row wrap">
        <span className={problem ? "error small-text" : "muted small-text"}>
          {problem || (!lib ? "Euros のライブラリを読んでいます…" : `Euros のライブラリ:${lib.library}(本に使える画像 ${usableCount}枚)`)}
        </span>
        <button className="small" onClick={() => void reload()}>
          読み直す
        </button>
      </div>

      <h4>表紙</h4>
      {chosen.cover ? (
        choice(chosen.cover, "cover", () => edit((b) => void delete b.cover))
      ) : (
        <div className="row">
          <button className="small" disabled={!lib} onClick={() => void pick({ slot: "cover" })}>
            表紙を選ぶ
          </button>
        </div>
      )}

      <h4>カラー口絵・登場人物紹介・地図</h4>
      {chosen.front.map((ref, i) => choice(ref, "front", () => edit((b) => void b.front.splice(i, 1)), `${i + 1}枚目`))}
      <div className="row">
        <button className="small" disabled={!lib} onClick={() => void pick({ slot: "front" })}>
          ＋ 追加
        </button>
      </div>

      {places.map((p) => {
        const head = chosen.heads[p.key];
        const scenes = chosen.scenes[p.key] ?? [];
        const at = Math.min(sceneOf[p.key] ?? 0, p.scenes.length - 1);
        return (
          <div key={p.key} className="entry">
            <h4>{p.label}</h4>
            {head ? (
              choice(head, "head", () => edit((b) => void delete b.heads[p.key]), "章扉")
            ) : (
              <div className="row">
                <button className="small" disabled={!lib} onClick={() => void pick({ slot: "head", place: p.key })}>
                  章扉を選ぶ
                </button>
              </div>
            )}
            {scenes.map((x, i) =>
              choice(
                x.ref,
                "scene",
                () =>
                  edit((b) => {
                    b.scenes[p.key]?.splice(i, 1);
                    if (!b.scenes[p.key]?.length) delete b.scenes[p.key];
                  }),
                `挿絵:${x.scene + 1}つ目の場面のあと${x.scene >= p.scenes.length ? "(その場面はもうありません)" : ""}`,
              ),
            )}
            <div className="row">
              <select value={at} onChange={(e) => setSceneOf({ ...sceneOf, [p.key]: Number(e.target.value) })}>
                {p.scenes.map((s, i) => (
                  <option key={i} value={i}>
                    {i + 1}つ目の場面のあと:{s.slice(0, 20)}…
                  </option>
                ))}
              </select>
              <button className="small" disabled={!lib} onClick={() => void pick({ slot: "scene", place: p.key, scene: at })}>
                ＋ 挿絵を追加
              </button>
            </div>
          </div>
        );
      })}

      {picking && (
        <div className="art-zoom" onClick={close}>
          <div className="art-zoom-body euros-pick" onClick={(e) => e.stopPropagation()}>
            <strong>{picking.slot === "cover" ? "表紙" : picking.slot === "front" ? "口絵など" : picking.slot === "head" ? "章扉" : "挿絵"}を選ぶ</strong>
            {noticeShown && <span className="error small-text">{noticeShown}</span>}
            {!loading && problem && <span className="error small-text">{problem}</span>}
            {loading ? (
              <p className="muted small-text">Euros のライブラリを読んでいます…</p>
            ) : problem ? null : list.length ? (
              <div className="row wrap">
                {list.map((c) => (
                  <div key={`${c.artwork.id}-${c.image.id}`} className="stack" style={{ width: 130 }}>
                    <EurosThumb artworkId={c.artwork.id} file={c.image.file} lib={lib} onClick={() => void choose(c)} title="これを選ぶ" needImage />
                    <span className="small-text">
                      {c.artwork.title || "(題名なし)"}
                      {isSpread(c.image) && <SpreadMark />}
                    </span>
                    <span className="muted small-text">
                      {c.artwork.purpose && PURPOSE_LABEL[c.artwork.purpose]} {c.image.width}×{c.image.height}
                      {c.artwork.notos?.storyId === doc.id ? " / この物語" : ""}
                      {c.image.nsfw ? " / NSFW" : ""}
                    </span>
                  </div>
                ))}
              </div>
            ) : (
              <p className="muted small-text">
                選べる画像がありません。Euros で作品の用途を決め、Euros 0.8 以降で描いた「販売に使える」印のある画像だけが出ます。
              </p>
            )}
            <div className="row">
              <button className="small" disabled={loading || checking} onClick={() => void pick(picking)}>
                読み直す
              </button>
              <button className="small" onClick={close}>
                閉じる
              </button>
            </div>
          </div>
        </div>
      )}
      {zoom && (
        <div className="art-zoom" onClick={() => setZoom(null)}>
          <div className="art-zoom-body" onClick={(e) => e.stopPropagation()}>
            {zoomed ? (
              <EurosThumb artworkId={zoomed.artwork.id} file={zoomed.image.file} lib={lib} onClick={() => setZoom(null)} />
            ) : (
              <span className="error small-text">Euros に画像が見つかりません(消したか、ライブラリの場所が変わった)</span>
            )}
            <div className="row">
              <button className="small" onClick={() => setZoom(null)}>
                閉じる
              </button>
            </div>
          </div>
        </div>
      )}
    </Section>
  );
}
