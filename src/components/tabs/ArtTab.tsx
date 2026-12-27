import { useEffect, useRef, useState } from "react";
import type { ArtBox, ArtImage, ArtItem, ArtKind, ArtSet, CharacterSheet, Doc, Settings } from "../../types";
import { isAnthology } from "../../types";
import type { ArtJob } from "../../hooks";
import { ART_KINDS, ART_KIND_ORDER, DEFAULT_ART_STYLE, artCharacters, artPlaces, artNegative, artReferences, needsNegativeEn, redrawArea, staleLooks, staleNegative, chosenImage, coverTextBoxes, emptyArt, exportArtImage, fullArtPrompt, newArtItem, overlaysCoverText, toGrayscale, usesReference } from "../../lib/art";
import { ComfyMaintenance, comfyIsLocal, DEFAULT_NEGATIVE, ENGINE_LABEL, canReference, connectError, detectComfy, generateImage, type Box1000, type ComfyModels } from "../../lib/comfy";
import { unloadModel } from "../../lib/ollama";
import { generateArtCaption, generateArtLooks, translateArtText } from "../../lib/pipeline";
import { artCaptionPrompt, artLooksPrompt, artLookTrimPrompt, artNegativePrompt, artTranslatePrompt } from "../../lib/prompts";
import { deleteArt, loadArt, saveArt } from "../../lib/storage";
import { saveFile as saveToFile } from "../../lib/platform";
import { newId, sameName } from "../../lib/text";
import { Section, SectionMenu } from "../ui";
import { ArtLayoutEditor, staleBox } from "./ArtLayout";

export interface ArtControl {
  job: ArtJob | null;
  start: (docId: string, itemId: string, work: (signal: AbortSignal, stage: (text: string) => void) => Promise<void>) => Promise<void>;
  stop: () => void;
  update: (id: string, mutator: (draft: Doc) => void) => Promise<void> | void;
}

const MAX_SEED = 2 ** 40;

const worldOf = (doc: Doc) => (isAnthology(doc) ? (doc.world ?? "") : doc.bible.worldview);
const genreOf = (doc: Doc) => (isAnthology(doc) ? (doc.genre ?? "") : doc.genre);
const synopsisOf = (doc: Doc) => (isAnthology(doc) ? doc.episodes.map((e) => e.synopsis).filter(Boolean).join(" ") : doc.synopsis);

/** 作った説明文を入れる(日本語と英語はそろっている扱いにする) */
function setCaption(x: ArtItem, r: { caption: string; captionJa: string }) {
  x.prompt = r.caption;
  x.promptJa = r.captionJa || undefined;
  x.promptFrom = x.promptJa;
  x.promptEdited = false;
}

/** 保存した画像を表示する */
export function ArtThumb(props: { docId: string; image: ArtImage; selected: boolean; onClick: () => void }) {
  const [url, setUrl] = useState("");
  useEffect(() => {
    let alive = true;
    let made = "";
    void loadArt(props.docId, props.image.file)
      .then((bytes) => {
        made = URL.createObjectURL(new Blob([bytes as BlobPart], { type: "image/png" }));
        if (alive) setUrl(made);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      if (made) URL.revokeObjectURL(made);
    };
  }, [props.docId, props.image.file]);
  return (
    <button className={`art-thumb${props.selected ? " selected" : ""}`} onClick={props.onClick} title={`シード ${props.image.seed}`}>
      {url ? <img src={url} alt="" /> : <span className="muted small-text">読み込み中</span>}
    </button>
  );
}

function ArtItemCard(props: {
  doc: Doc;
  art: ArtSet;
  item: ArtItem;
  characters: CharacterSheet[];
  models: ComfyModels | null;
  settings: Settings;
  running: boolean;
  control: ArtControl;
}) {
  const { doc, art, item, characters, models, settings, control } = props;
  const k = ART_KINDS[item.kind];
  const [zoom, setZoom] = useState<ArtImage | null>(null);
  const [message, setMessage] = useState("");
  // 何枚か作って選ぶので、既定は4枚
  const [count, setCount] = useState(4);
  const docId = doc.id;
  const places = artPlaces(doc);
  const place = places.find((p) => p.key === item.place);
  const job = control.job;
  const mine = job?.docId === docId && job.itemId === item.id;
  const busy = !!job && !job.error;

  /** このカードの項目を書き換える(生成の途中で別の物語を開いても、元の物語に残す) */
  const patch = (m: (x: ArtItem) => void) =>
    control.update(docId, (d) => {
      const x = d.art?.items.find((i) => i.id === item.id);
      if (x) m(x);
    });

  const writeCaption = () =>
    void control.start(docId, item.id, async (signal, stage) => {
      stage("説明文を作成中");
      const base = { title: doc.title, genre: genreOf(doc), world: worldOf(doc) };
      if (item.kind === "sheet") {
        const character = characters.find((c) => sameName(c.name, item.characters[0] ?? ""));
        if (!character) throw new Error("この人物は設定資料にありません");
        const r = await generateArtLooks(settings, artLooksPrompt({ ...base, character }), signal);
        await patch((x) => {
          setCaption(x, r);
          x.notHuman = !r.human || undefined;
        });
        return;
      }
      const scene = k.place === "scene" ? (place?.scenes[item.scene ?? 0] ?? "") : k.place === "chapter" ? (place?.scenes[0] ?? "") : "";
      const r = await generateArtCaption(
        settings,
        artCaptionPrompt({ ...base, kind: k.label, synopsis: synopsisOf(doc), scene, request: item.title === k.label ? "" : item.title, characters }),
        signal,
      );
      const names = r.characters.filter((n) => characters.some((c) => sameName(c.name, n))).slice(0, 3);
      await patch((x) => {
        setCaption(x, r);
        if (k.people && !x.characters.length) x.characters = names;
      });
    });

  // ---- 日本語と英語の説明 ----
  const [translating, setTranslating] = useState<"" | "en" | "ja">("");
  const [translateError, setTranslateError] = useState("");
  const translation = useRef<AbortController | null>(null);
  /** 日本語を直したのに、英語がまだ訳し直されていない */
  const stale = !!item.promptJa?.trim() && item.promptJa !== item.promptFrom;
  const castOf = () => {
    const chosen = characters.filter((c) => item.characters.some((n) => sameName(c.name, n)));
    return chosen.length || item.kind === "sheet" ? chosen : characters.slice(0, 8);
  };

  const translate = async (to: "en" | "ja", text: string, signal: AbortSignal) => {
    // 直す前の日本語と英語があれば渡し、変わっていない部分の英語を保つ
    const previous = to === "en" && item.promptFrom?.trim() && item.prompt.trim() ? { ja: item.promptFrom, en: item.prompt } : undefined;
    return translateArtText(settings, artTranslatePrompt({ text, to, sheet: item.kind === "sheet", characters: castOf(), previous }), signal);
  };

  /** カードの中で訳す(生成の順番待ちとは別に動かす) */
  const translateHere = async (to: "en" | "ja") => {
    translation.current?.abort();
    const ac = new AbortController();
    translation.current = ac;
    setTranslating(to);
    setTranslateError("");
    try {
      if (to === "en") {
        const ja = item.promptJa ?? "";
        const en = await translate("en", ja, ac.signal);
        if (ac.signal.aborted) return;
        await patch((x) => {
          x.prompt = en;
          x.promptFrom = ja;
          x.promptEdited = false;
        });
      } else {
        const ja = await translate("ja", item.prompt, ac.signal);
        if (ac.signal.aborted) return;
        await patch((x) => {
          x.promptJa = ja;
          x.promptFrom = ja;
          x.promptEdited = false;
        });
      }
    } catch (e) {
      if (!ac.signal.aborted) setTranslateError(`訳せませんでした:${e instanceof Error ? e.message : String(e)}`);
    } finally {
      if (translation.current === ac) {
        translation.current = null;
        setTranslating("");
      }
    }
  };

  // 日本語を直したら、手が止まって少し経ってから英語に訳し直す
  // 画像の作業中(ほかの項目も含む)は訳さない。小説用のモデルが GPU に載ると ComfyUI が止まることがあるため
  const working = busy;
  useEffect(() => {
    if (!stale || working) return;
    const timer = setTimeout(() => void translateHere("en"), 1500);
    return () => clearTimeout(timer);
  }, [item.promptJa, item.promptFrom, working]);

  // 枠の説明も、日本語を直したら少し経ってから訳し直す(本文の説明の訳し直しを先にする)
  const [boxTranslating, setBoxTranslating] = useState("");
  const boxTranslation = useRef<AbortController | null>(null);
  const staleBoxes = (item.layout ?? []).filter(staleBox);
  const boxEnglish = (b: ArtBox, signal: AbortSignal) =>
    translateArtText(
      settings,
      artTranslatePrompt({
        text: b.captionJa,
        to: "en",
        sheet: false,
        characters: castOf(),
        previous: b.captionFrom?.trim() && b.caption.trim() ? { ja: b.captionFrom, en: b.caption } : undefined,
        box: { kind: b.kind, name: b.name, text: b.text },
      }),
      signal,
    );
  const translateBox = async (b: ArtBox, signal: AbortSignal) => {
    const en = await boxEnglish(b, signal);
    if (signal.aborted) return;
    await patch((x) => {
      const y = x.layout?.find((z) => z.id === b.id);
      if (y && y.captionJa === b.captionJa) Object.assign(y, { caption: en, captionFrom: b.captionJa });
    });
  };
  const boxKey = staleBoxes.map((b) => b.id + b.captionJa).join("|");
  useEffect(() => {
    const b = staleBoxes[0];
    if (!b || working || stale || translating) return;
    const timer = setTimeout(() => {
      boxTranslation.current?.abort();
      const ac = new AbortController();
      boxTranslation.current = ac;
      setBoxTranslating(b.id);
      void translateBox(b, ac.signal)
        .catch(() => undefined)
        .finally(() => {
          if (boxTranslation.current === ac) {
            boxTranslation.current = null;
            setBoxTranslating("");
          }
        });
    }, 1500);
    return () => clearTimeout(timer);
  }, [boxKey, working, stale, translating]);

  useEffect(() => () => (translation.current?.abort(), boxTranslation.current?.abort()), []);

  const editJa = (value: string) => {
    translation.current?.abort();
    setTranslateError("");
    void patch((x) => void (x.promptJa = value));
  };

  const editEn = (value: string) => {
    // 直接直した英語は、日本語を直すまでそのまま使う
    if (translating === "en") translation.current?.abort();
    void patch((x) => {
      x.prompt = value;
      x.promptFrom = x.promptJa;
      x.promptEdited = !!x.promptJa?.trim();
    });
  };

  /** 画像を作る。redraw があれば、採用中の画像のその範囲だけを描き直す */
  const generate = (redraw?: { file: string; boxes: Box1000[] }) =>
    void control.start(docId, item.id, async (signal, stage) => {
      translation.current?.abort();
      boxTranslation.current?.abort();
      let current = item;
      if (stale) {
        // 訳し直しが済んでいなければ、先に訳してから描く
        stage("英語に訳しています");
        const ja = item.promptJa ?? "";
        const en = await translate("en", ja, signal);
        current = { ...item, prompt: en, promptFrom: ja, promptEdited: false };
        await patch((x) => {
          x.prompt = en;
          x.promptFrom = ja;
          x.promptEdited = false;
        });
      }
      if (staleBoxes.length) {
        stage("枠の説明を英語に訳しています");
        const layout: ArtBox[] = [];
        for (const b of current.layout ?? []) {
          if (!staleBox(b)) layout.push(b);
          else {
            const en = await boxEnglish(b, signal);
            layout.push({ ...b, caption: en, captionFrom: b.captionJa });
          }
        }
        current = { ...current, layout };
        await patch((x) => void (x.layout = layout));
      }
      if (staleNegative(current)) {
        stage("描かないものを英語に訳しています");
        const ja = current.negative ?? "";
        const en = await translateArtText(settings, artNegativePrompt(ja), signal);
        current = { ...current, negativeEn: en, negativeFrom: ja };
        await patch((x) => {
          x.negativeEn = en;
          x.negativeFrom = ja;
        });
      }
      // シートの外見に描かないもの(持ち物など)が書いてあると、そちらが勝つので、この画像では外見から除く
      const trims = staleLooks(art, current);
      if (trims.length) {
        stage("人物の外見から描かないものを除いています");
        const looks = (current.looks ?? []).filter((l) => !trims.some((t) => t.name === l.name));
        for (const t of trims) looks.push({ ...t, prompt: await translateArtText(settings, artLookTrimPrompt(t.from, t.negative), signal) });
        current = { ...current, looks };
        await patch((x) => void (x.looks = looks));
      }
      // ComfyUI が同じ PC なら、小説用のモデルを GPU から外してから描く(載ったままだと ComfyUI が GPU のエラーで止まることがあった)
      if (comfyIsLocal(settings.comfyUrl)) {
        stage("小説用のモデルをGPUから外しています");
        await unloadModel(settings);
      }
      const m = models ?? (await detectComfy(settings));
      for (let n = 0; n < count; n++) {
        const prefix = (redraw ? "枠の描き直し:" : "") + (count > 1 ? `${n + 1}/${count}枚目:` : "");
        const seed = Math.floor(Math.random() * MAX_SEED);
        const [width, height] = item.size ?? [k.width, k.height];
        // 参照できないモデル(LoRA のない MOSS-Image)なら、参照せず説明文だけで描く
        const target = canReference(m) ? current : { ...current, noReference: true };
        const prompt = fullArtPrompt(art, target, m.engine);
        const references = [];
        for (const f of artReferences(art, target)) references.push({ name: `notos_${f}.png`, bytes: await loadArt(docId, f) });
        const png = await generateImage(settings, m, {
            prompt,
            width,
            height,
            final: k.final,
            seed,
            references,
            negative: artNegative(current),
            baseNegative: art.negative,
            upscale: settings.imageUpscale,
            redraw: redraw && { name: `notos_redraw_${redraw.file}.png`, bytes: await loadArt(docId, redraw.file), boxes: redraw.boxes },
          }, signal, (t) => stage(prefix + t));
        const bytes = k.mono ? await toGrayscale(png) : png;
        const file = newId();
        await saveArt(docId, file, bytes);
        const [w, h] = k.final ?? [width, height];
        await patch((x) => {
          x.images.push({ file, seed, prompt, width: w, height: h, createdAt: new Date().toISOString() });
          x.chosen ??= file;
        });
      }
    });

  const saveFile = async (image: ArtImage) => {
    setMessage("");
    try {
      const safe = `${doc.title}_${item.title}`.replace(/[\\/:*?"<>|]/g, "_").slice(0, 80);
      const saved = await saveToFile(`${safe}.jpg`, { name: "JPEG", extensions: ["jpg"] }, () => exportArtImage(doc, item, image.file, doc.author || settings.author));
      if (saved) setMessage(saved);
    } catch (e) {
      setMessage(`保存に失敗しました:${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const removeImage = async (image: ArtImage) => {
    if (!window.confirm("この画像を削除しますか?")) return;
    setZoom(null);
    await deleteArt(docId, image.file);
    await patch((x) => {
      x.images = x.images.filter((y) => y.file !== image.file);
      if (x.chosen === image.file) x.chosen = x.images.at(-1)?.file;
    });
  };

  const removeItem = async () => {
    if (!window.confirm(`「${item.title}」と作った画像をすべて削除しますか?`)) return;
    for (const image of item.images) await deleteArt(docId, image.file);
    await control.update(docId, (d) => {
      if (d.art) d.art.items = d.art.items.filter((i) => i.id !== item.id);
    });
  };

  const chosen = chosenImage(item);
  const referable = artReferences(art, { ...item, noReference: false }).length;
  const author = doc.author || settings.author;
  const sheetNames = art.items.filter((i) => i.kind === "sheet" && i.prompt.trim()).map((i) => i.characters[0]);

  return (
    <div className="entry">
      <div className="row">
        {item.kind === "sheet" ? (
          <strong className="grow">{item.title}</strong>
        ) : (
          <input className="grow" value={item.title} placeholder="名前(作者の希望として説明文の作成にも使います)" onChange={(e) => void patch((x) => void (x.title = e.target.value))} />
        )}
        <button className="small danger" disabled={mine && busy} onClick={() => void removeItem()}>
          削除
        </button>
      </div>

      {k.place && (
        <div className="row wrap">
          <select
            style={{ width: "auto" }}
            value={item.place ?? ""}
            onChange={(e) =>
              void patch((x) => {
                x.place = e.target.value || undefined;
                x.scene = 0;
              })
            }
          >
            <option value="">(入れる場所を選択)</option>
            {places.map((p) => (
              <option key={p.key} value={p.key}>
                {p.label}
              </option>
            ))}
          </select>
          {k.place === "scene" && place && (
            <select style={{ width: "auto" }} value={item.scene ?? 0} onChange={(e) => void patch((x) => void (x.scene = Number(e.target.value)))}>
              {place.scenes.map((s, i) => (
                <option key={i} value={i}>
                  場面{i + 1}の後:{s.slice(0, 20)}…
                </option>
              ))}
            </select>
          )}
        </div>
      )}

      {item.kind === "free" && (
        <div className="row wrap">
          <label className="row">
            <span className="muted small-text">幅</span>
            <input type="number" step={16} min={512} max={2048} style={{ width: 90 }} value={item.size?.[0] ?? k.width} onChange={(e) => void patch((x) => void (x.size = [snap(e.target.value), x.size?.[1] ?? k.height]))} />
          </label>
          <label className="row">
            <span className="muted small-text">高さ</span>
            <input type="number" step={16} min={512} max={2048} style={{ width: 90 }} value={item.size?.[1] ?? k.height} onChange={(e) => void patch((x) => void (x.size = [x.size?.[0] ?? k.width, snap(e.target.value)]))} />
          </label>
        </div>
      )}

      {k.people && (
        <div className="art-people">
          <span className="muted small-text">描く人物:</span>
          {sheetNames.length === 0 && <span className="muted small-text">キャラクターシートで外見を決めると選べます</span>}
          {sheetNames.map((name) => (
            <label key={name} className="check">
              <input
                type="checkbox"
                checked={item.characters.includes(name)}
                onChange={(e) =>
                  void patch((x) => {
                    x.characters = e.target.checked ? [...x.characters, name] : x.characters.filter((n) => n !== name);
                  })
                }
              />
              {name}
            </label>
          ))}
        </div>
      )}

      <div className="art-bilingual">
        <label className="field">
          <span>{item.kind === "sheet" ? "外見の説明(日本語。直すと英語も直ります)" : "絵の説明(日本語。直すと英語も直ります)"}</span>
          <textarea
            rows={5}
            value={item.promptJa ?? ""}
            placeholder={item.prompt.trim() ? "「英語から日本語を作る」で訳せます" : "「説明文を作る」で作るか、日本語で書いてください"}
            onChange={(e) => editJa(e.target.value)}
          />
        </label>
        <label className="field">
          <span>{item.kind === "sheet" ? "英語(画像の生成とほかの画像に使います)" : "英語(画像の生成に使います)"}</span>
          <textarea rows={5} className={stale ? "art-stale" : undefined} value={item.prompt} onChange={(e) => editEn(e.target.value)} />
        </label>
      </div>
      <div className="row wrap">
        {translating === "en" ? (
          <span className="running small-text">● 英語に訳しています</span>
        ) : translating === "ja" ? (
          <span className="running small-text">● 日本語に訳しています</span>
        ) : stale ? (
          <span className="muted small-text">{working ? "日本語を直しました。画像の作業が終わってから英語に訳し直します" : "日本語を直しました。少し経つと英語に訳し直します"}</span>
        ) : item.promptEdited ? (
          <span className="muted small-text">英語を直接直しました(日本語には反映されていません)</span>
        ) : null}
        {!translating && item.prompt.trim() && (!item.promptJa?.trim() || item.promptEdited) && (
          <button className="small" disabled={working} onClick={() => void translateHere("ja")}>
            英語から日本語を作る
          </button>
        )}
        {!translating && translateError && stale && (
          <button className="small" disabled={working} onClick={() => void translateHere("en")}>
            英語に訳し直す
          </button>
        )}
      </div>
      {translateError && <p className="error small-text">{translateError}</p>}

      {item.kind !== "sheet" && (
        <label className="field">
          <span>この画像に描かないもの(ネガティブプロンプト。作品全体の設定に足して使います)</span>
          <input
            value={item.negative ?? ""}
            placeholder="例:バット、長袖"
            onChange={(e) => void patch((x) => void (x.negative = e.target.value || undefined))}
          />
          {needsNegativeEn(item) &&
            (staleNegative(item) ? (
              <span className="muted small-text">「画像を作る」のときに英語に訳します</span>
            ) : (
              <span className="muted small-text">英語:{item.negativeEn}</span>
            ))}
          {models?.engine === "minimax_h3" && item.negative?.trim() && (
            <span className="muted small-text">MiniMax-H3-Image ではネガティブプロンプトは効きません。人物の外見から除くことだけをします</span>
          )}
        </label>
      )}

      {item.kind !== "sheet" && (
        <details className="art-layout-details" open={!!item.layout?.length}>
          <summary className="small-text">枠の配置(人物・物・文字を置く場所){item.layout?.length ? `:${item.layout.length}個` : ""}</summary>
          <ArtLayoutEditor
            docId={docId}
            boxes={item.layout ?? []}
            width={(item.size ?? [k.width, k.height])[0]}
            height={(item.size ?? [k.width, k.height])[1]}
            backdrop={chosen?.file}
            sheetNames={sheetNames}
            title={doc.title}
            author={author}
            translating={boxTranslating}
            onChange={(layout) => void patch((x) => void (x.layout = layout.length ? layout : undefined))}
            onRedraw={chosen ? (id) => generate({ file: chosen.file, boxes: redrawArea(item.layout ?? [], [id]).boxes }) : undefined}
            redrawDisabled={busy || props.running || !models}
          />
          {item.kind === "cover" && !item.layout?.some((b) => b.kind === "text") && (
            <button className="small" onClick={() => void patch((x) => void (x.layout = [...(x.layout ?? []), ...coverTextBoxes(doc.title, author)]))}>
              題名・著者名の枠を置く
            </button>
          )}
        </details>
      )}

      <div className="row wrap">
        <button className="small" disabled={busy || props.running} onClick={writeCaption}>
          説明文を作る
        </button>
        <button
          className="small primary"
          disabled={busy || props.running || !models || !(item.prompt.trim() || item.promptJa?.trim() || item.layout?.length)}
          title={props.running ? "本文の生成中は画像を作れません(同じGPUを使うため)" : undefined}
          onClick={() => generate()}
        >
          画像を作る
        </button>
        <select style={{ width: "auto" }} value={count} onChange={(e) => setCount(Number(e.target.value))}>
          {[1, 2, 3, 4].map((n) => (
            <option key={n} value={n}>
              {n}枚
            </option>
          ))}
        </select>
        {models && canReference(models) && referable > 0 && (
          <label className="check" title="人物の見た目が揃いやすくなりますが、時間は長くかかります。参照に使う LoRA はライセンスが確認できていないため、販売する本の画像では使わないでください">
            <input type="checkbox" checked={usesReference(item)} onChange={(e) => void patch((x) => void (x.noReference = !e.target.checked))} />
            シートの画像を参照する({referable}人)
          </label>
        )}
        {item.kind === "sheet" && (
          <label className="check" title="人が持った絵や、人の姿にならないようにします">
            <input type="checkbox" checked={!!item.notHuman} onChange={(e) => void patch((x) => void (x.notHuman = e.target.checked || undefined))} />
            人ではない(ロボット・動物・物など)
          </label>
        )}
        {item.kind === "cover" && (
          <label className="check">
            <input type="checkbox" checked={overlaysCoverText(item)} onChange={(e) => void patch((x) => void (x.coverText = e.target.checked))} />
            保存とEPUBで題名と著者名を画像の上に重ねる
          </label>
        )}
        {mine && busy && (
          <>
            <span className="running">● {job.stage}</span>
            <button className="small" onClick={control.stop}>
              停止
            </button>
          </>
        )}
      </div>
      {mine && job.error && <p className="error small-text">{job.error}</p>}
      {message && <p className={message.startsWith("保存に失敗") ? "error small-text" : "muted small-text"}>{message}</p>}

      {item.images.length > 0 && (
        <div className="art-gallery">
          {item.images.map((image) => (
            <ArtThumb key={image.file} docId={docId} image={image} selected={image.file === chosen?.file} onClick={() => setZoom(image)} />
          ))}
        </div>
      )}

      {zoom && (
        <div className="art-zoom" onClick={() => setZoom(null)}>
          <div className="art-zoom-body" onClick={(e) => e.stopPropagation()}>
            <ArtThumb docId={docId} image={zoom} selected={false} onClick={() => setZoom(null)} />
            <div className="row wrap">
              <span className="muted small-text">
                {zoom.width}×{zoom.height}
              </span>
              <button
                className="small primary"
                disabled={zoom.file === chosen?.file}
                onClick={() => void patch((x) => void (x.chosen = zoom.file))}
              >
                {zoom.file === chosen?.file ? "採用中" : "これを採用する"}
              </button>
              <button className="small" onClick={() => void saveFile(zoom)}>
                JPEGで保存
              </button>
              <button className="small danger" onClick={() => void removeImage(zoom)}>
                削除
              </button>
              <button className="small" onClick={() => setZoom(null)}>
                閉じる
              </button>
            </div>
            <small className="muted">シード {zoom.seed}</small>
          </div>
        </div>
      )}
    </div>
  );
}

/** 画像の大きさは16の倍数にする */
const snap = (v: string) => Math.min(2048, Math.max(512, Math.round((Number(v) || 1024) / 16) * 16));

/** 表紙・口絵・挿絵などを ComfyUI(MOSS-Image)で作る画面 */
export function ArtTab(props: { doc: Doc; settings: Settings; running: boolean; art: ArtControl }) {
  const { doc, settings, art: control } = props;
  // 本文の生成中に画像を作れないのは、ComfyUI が同じ PC で GPU を取り合うときだけ
  const gpuBusy = props.running && comfyIsLocal(settings.comfyUrl);
  const art = doc.art ?? emptyArt();
  const [models, setModels] = useState<ComfyModels | null>(null);
  const [status, setStatus] = useState("接続を確認中…");
  const characters = artCharacters(doc);
  const checked = useRef("");

  // メンテナンス中だったときは、知らせてきた時間が過ぎたら確かめ直す(画面を閉じたら取りやめる)
  const retry = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(retry.current), []);
  const check = async () => {
    window.clearTimeout(retry.current);
    setStatus("接続を確認中…");
    try {
      const m = await detectComfy(settings);
      setModels(m);
      setStatus(
        `接続しました:${ENGINE_LABEL[m.engine]}(${m.unet})${m.upscale && m.engine === "moss" ? ` / 拡大:${m.upscale}` : ""}${canReference(m) ? " / シートの画像の参照:可" : " / シートの画像の参照:不可(説明文だけで描きます)"}`,
      );
    } catch (e) {
      setModels(null);
      setStatus(connectError(e, settings));
      if (e instanceof ComfyMaintenance) retry.current = window.setTimeout(() => void check(), e.retryAfter * 1000);
    }
  };

  // 設定で URL やモデルを変えたら、つなぎ直す
  const connection = JSON.stringify([settings.comfyUrl, settings.imageEngine ?? "moss", settings.imageFiles ?? {}]);
  useEffect(() => {
    if (checked.current === connection) return;
    checked.current = connection;
    void check();
  }, [connection]);

  const add = (item: ArtItem) =>
    void control.update(doc.id, (d) => {
      d.art ??= emptyArt();
      d.art.items.push(item);
    });

  const addSheet = (name: string) => add({ ...newArtItem("sheet", name), characters: [name] });

  const withoutSheet = characters.filter((c) => !art.items.some((i) => i.kind === "sheet" && sameName(i.characters[0] ?? "", c.name)));

  const sectionOf = (kind: ArtKind) => {
    const k = ART_KINDS[kind];
    const items = art.items.filter((i) => i.kind === kind);
    return (
      <Section
        key={kind}
        id={`art-${kind}`}
        title={k.label}
        actions={
          kind !== "sheet" && (k.many || !items.length) ? (
            <button className="small" onClick={() => add(kind === "cover" ? { ...newArtItem(kind), layout: coverTextBoxes(doc.title, doc.author || settings.author) } : newArtItem(kind))}>
              ＋ 追加
            </button>
          ) : undefined
        }
      >
        <p className="muted small-text">{k.desc}</p>
        {kind === "sheet" && withoutSheet.length > 0 && (
          <div className="row wrap">
            {withoutSheet.map((c) => (
              <button key={c.name} className="small" onClick={() => addSheet(c.name)}>
                ＋ {c.name}
              </button>
            ))}
          </div>
        )}
        {items.map((item) => (
          <ArtItemCard key={item.id} doc={doc} art={art} item={item} characters={characters} models={models} settings={settings} running={gpuBusy} control={control} />
        ))}
      </Section>
    );
  };

  // 縦に長いので、左のメニューで各項目へ移動できるようにする
  const sections: [string, string][] = [
    ["art-setup", "画像生成の準備"],
    ...ART_KIND_ORDER.map((kind): [string, string] => {
      const n = art.items.filter((i) => i.kind === kind).length;
      return [`art-${kind}`, n ? `${ART_KINDS[kind].label}(${n})` : ART_KINDS[kind].label];
    }),
  ];

  return (
    <div className="info-layout">
      <SectionMenu sections={sections} />
      <div className="stack">
      <Section id="art-setup" title="画像生成の準備">
        <div className="row wrap">
          <span className={models ? "muted small-text" : "error small-text"}>{status}</span>
          <button className="small" onClick={() => void check()}>
            再確認
          </button>
        </div>
        <label className="field">
          <span>画風(英語。すべての画像に使います)</span>
          <textarea
            rows={2}
            value={art.style}
            onChange={(e) =>
              void control.update(doc.id, (d) => {
                d.art ??= emptyArt();
                d.art.style = e.target.value;
              })
            }
          />
        </label>
        {art.style !== DEFAULT_ART_STYLE && (
          <div className="row">
            <button
              className="small"
              onClick={() =>
                void control.update(doc.id, (d) => {
                  if (d.art) d.art.style = DEFAULT_ART_STYLE;
                })
              }
            >
              既定の画風に戻す
            </button>
          </div>
        )}
        <label className="field">
          <span>描いてほしくないもの(ネガティブプロンプト。英語、カンマ区切り。すべての画像に使います。nsfw は消しても必ず入れます)</span>
          <textarea
            rows={2}
            value={art.negative ?? DEFAULT_NEGATIVE}
            onChange={(e) =>
              void control.update(doc.id, (d) => {
                d.art ??= emptyArt();
                d.art.negative = e.target.value === DEFAULT_NEGATIVE ? undefined : e.target.value;
              })
            }
          />
        </label>
        {art.negative !== undefined && (
          <div className="row">
            <button
              className="small"
              onClick={() =>
                void control.update(doc.id, (d) => {
                  if (d.art) d.art.negative = undefined;
                })
              }
            >
              既定のネガティブプロンプトに戻す
            </button>
          </div>
        )}
        <p className="muted small-text">
          作り方:キャラクターシートで人物の外見を決め、次に表紙や挿絵で描く人物を選びます。シートで採用した画像は参照に使います(1枚につき4人まで)。「説明文を作る」で小説用のモデルが説明文を書き、「画像を作る」でComfyUIが生成します。採用した画像はEPUBに入ります。
        </p>
      </Section>
      {ART_KIND_ORDER.map(sectionOf)}
      </div>
    </div>
  );
}
