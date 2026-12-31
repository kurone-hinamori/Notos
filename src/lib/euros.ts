import type { BookImages, EurosRef } from "../types";
import type { BookArt } from "./art";

// Euros の作品(artworks)から、本に入れる表紙・挿絵などを選ぶ。
// 形は Euros の docs/character-format.md(「販売に使えるかの印」「Notos の本で使うとき」)に合わせる。
// Notos は Euros のライブラリを読むだけで、書き換えない。

export type EurosPurpose = "cover" | "frontispiece" | "cast" | "map" | "chapter" | "illustration" | "promo" | "other";

export interface EurosArtImage {
  id: string;
  /** 作品のフォルダーの中のパス(sheets/<id>.png) */
  file: string;
  width: number;
  height: number;
  createdAt?: string;
  nsfw?: boolean;
  /** 販売に使えるかの印。ないときは使えない */
  commercial?: { ok: boolean; reasons?: string[] };
  /** 描くように頼んだ文字 */
  texts?: { role: "title" | "author" | "other"; text: string }[];
  /** ほかの人から受け取ったもの。いつも使えない */
  imported?: boolean;
  /** 見開きの口絵(左右に分けない横長の1枚)。ないときは1ページの絵 */
  spread?: boolean;
}

export interface EurosArtwork {
  id: string;
  title?: string;
  updatedAt?: string;
  purpose?: EurosPurpose;
  notos?: { storyId?: string; title?: string };
  images?: EurosArtImage[];
}

export interface EurosLibrary {
  library: string;
  found: boolean;
  artworks: EurosArtwork[];
}

export const PURPOSE_LABEL: Record<EurosPurpose, string> = {
  cover: "表紙",
  frontispiece: "カラー口絵",
  cast: "登場人物紹介",
  map: "地図",
  chapter: "章扉",
  illustration: "挿絵",
  promo: "宣伝用",
  other: "そのほか",
};

/** 本の中の場所ごとに選べる用途 */
export type Slot = "cover" | "front" | "head" | "scene";
export const SLOT_PURPOSES: Record<Slot, EurosPurpose[]> = {
  cover: ["cover"],
  front: ["frontispiece", "cast", "map"],
  head: ["chapter"],
  scene: ["illustration"],
};

/** 販売する本に使える画像か */
export const usable = (image: EurosArtImage) => image.commercial?.ok === true && image.imported !== true;

/** 見開きの画像か */
export const isSpread = (image: EurosArtImage) => image.spread === true;

/** 見開きの大きさの目安(Euros が描く大きさ) */
const SPREAD_SIZE = { width: 2400, height: 1920 };

export interface Candidate {
  artwork: EurosArtwork;
  image: EurosArtImage;
}

/** その場所に選べる画像。この物語の作品を先に、新しい画像を先に並べる */
export function candidates(artworks: EurosArtwork[], slot: Slot, storyId: string): Candidate[] {
  const purposes = SLOT_PURPOSES[slot];
  const list = artworks
    .filter((a) => a.purpose && purposes.includes(a.purpose))
    .flatMap((artwork) => (artwork.images ?? []).filter(usable).map((image) => ({ artwork, image })));
  const mine = (c: Candidate) => (c.artwork.notos?.storyId === storyId ? 0 : 1);
  return list.sort((a, b) => mine(a) - mine(b) || (b.image.createdAt ?? "").localeCompare(a.image.createdAt ?? ""));
}

export const findImage = (artworks: EurosArtwork[], ref: EurosRef): Candidate | undefined => {
  const artwork = artworks.find((a) => a.id === ref.artworkId);
  const image = artwork?.images?.find((i) => i.id === ref.imageId);
  return artwork && image ? { artwork, image } : undefined;
};

const squash = (s: string) => s.replace(/\s+/g, "");

/** 本に入れられない理由(なければ空) */
export function blockers(c: Candidate | undefined, slot: Slot): string[] {
  if (!c) return ["Euros に画像が見つかりません(消したか、ライブラリの場所が変わった)"];
  const out: string[] = [];
  if (c.image.imported) out.push("ほかの人から受け取った画像なので、販売に使えません");
  else if (!c.image.commercial) out.push("販売に使えるかの印がありません");
  else if (!c.image.commercial.ok) out.push(`販売に使えません:${(c.image.commercial.reasons ?? []).join(" ") || "理由の記録なし"}`);
  if (!c.artwork.purpose || !SLOT_PURPOSES[slot].includes(c.artwork.purpose))
    out.push(`作品の用途が${c.artwork.purpose ? `「${PURPOSE_LABEL[c.artwork.purpose]}」` : "未設定"}に変わっています`);
  return out;
}

/** 確かめてほしいこと(本には入れられる) */
export function cautions(c: Candidate, slot: Slot, title: string, author: string): string[] {
  const out: string[] = [];
  const { image } = c;
  if (slot === "cover") {
    const ratio = image.height / image.width;
    if (Math.abs(ratio - 1.6) > 0.08) out.push(`表紙の縦横の比が 1:1.6 ではありません(${image.width}×${image.height})`);
    else if (image.width < 1000) out.push(`表紙が小さめです(${image.width}×${image.height}。KDP の推奨は 1600×2560)`);
    const texts = image.texts;
    if (!texts) out.push("描くように頼んだ題名の記録がありません");
    else {
      const asked = (role: "title" | "author") => texts.filter((t) => t.role === role).map((t) => squash(t.text)).join("");
      if (asked("title") !== squash(title)) out.push(`絵の題名が物語と違います(絵:${asked("title") || "なし"})`);
      if (author.trim() && asked("author") !== squash(author)) out.push(`絵の著者名が違います(絵:${asked("author") || "なし"})`);
    }
  }
  if (isSpread(image)) {
    const size = `${image.width}×${image.height}`;
    if (image.width <= image.height) out.push(`見開きの絵なのに横長ではありません(${size})`);
    else if (image.width < SPREAD_SIZE.width || image.height < SPREAD_SIZE.height)
      out.push(`見開きの絵としては小さめです(${size}。目安は ${SPREAD_SIZE.width}×${SPREAD_SIZE.height})`);
  }
  if (image.nsfw) out.push("NSFW をオンにして描いた画像です");
  return out;
}

/** 本の中の画像の名前(EPUB のファイル名と id に使う) */
export const bookFile = (ref: EurosRef) => `e-${ref.artworkId}-${ref.imageId}`;

export const emptyBookImages = (): BookImages => ({ front: [], heads: {}, scenes: {} });

export const hasBookImages = (b: BookImages | undefined) =>
  !!b && (!!b.cover || b.front.length > 0 || Object.keys(b.heads).length > 0 || Object.values(b.scenes).some((s) => s.length > 0));

/** 選んだ画像すべて(場所つき) */
export function chosenRefs(b: BookImages): { slot: Slot; place?: string; ref: EurosRef }[] {
  return [
    ...(b.cover ? [{ slot: "cover" as const, ref: b.cover }] : []),
    ...b.front.map((ref) => ({ slot: "front" as const, ref })),
    ...Object.entries(b.heads).map(([place, ref]) => ({ slot: "head" as const, place, ref })),
    ...Object.entries(b.scenes).flatMap(([place, list]) => list.map((x) => ({ slot: "scene" as const, place, ref: x.ref }))),
  ];
}

/** EPUB に入れる形にする。挿絵は白黒にする */
export function bookArtOfEuros(b: BookImages): { art: BookArt; refs: Map<string, { ref: EurosRef; gray: boolean }> } {
  const refs = new Map<string, { ref: EurosRef; gray: boolean }>();
  const name = (ref: EurosRef, gray = false) => {
    const file = bookFile(ref) + (gray ? "-g" : "");
    refs.set(file, { ref, gray });
    return file;
  };
  const art: BookArt = {
    cover: b.cover && name(b.cover),
    front: b.front.map((r) => name(r)),
    heads: Object.fromEntries(Object.entries(b.heads).map(([k, r]) => [k, name(r)])),
    scenes: Object.fromEntries(Object.entries(b.scenes).map(([k, list]) => [k, list.map((x) => ({ scene: x.scene, file: name(x.ref, true) }))])),
  };
  return { art, refs };
}
