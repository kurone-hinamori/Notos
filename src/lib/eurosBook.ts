import type { Doc } from "../types";
import { artPlaces, toGrayscale, toJpeg, type BookArt } from "./art";
import { blockers, bookArtOfEuros, cautions, chosenRefs, findImage, type Slot } from "./euros";
import { isWeb } from "./platform";
import { eurosImage, eurosLibrary } from "./storage";

const SLOT_NAME: Record<Slot, string> = { cover: "表紙", front: "口絵など", head: "章扉", scene: "挿絵" };

/** 選んだ Euros の画像を、EPUB に入れる形で用意する。本に入れられない画像があれば止める */
export async function eurosBookArt(doc: Doc, title: string, author: string): Promise<{ art: BookArt; load: (file: string) => Promise<Uint8Array>; cautions: string[] }> {
  if (isWeb) throw new Error("Euros の画像を本に入れるときは、PC で出力してください");
  const { artworks, found, library } = await eurosLibrary();
  if (!found) throw new Error(`Euros のライブラリが見つかりません(${library})`);
  const places = new Map(artPlaces(doc).map((p) => [p.key, p.label]));
  const b = { ...doc.bookImages!, heads: { ...doc.bookImages!.heads }, scenes: { ...doc.bookImages!.scenes } };
  // 消した章・話の画像は本に入らないので、確かめない
  for (const k of Object.keys(b.heads)) if (!places.has(k)) delete b.heads[k];
  for (const k of Object.keys(b.scenes)) if (!places.has(k)) delete b.scenes[k];

  const problems: string[] = [];
  const notes: string[] = [];
  for (const c of chosenRefs(b)) {
    const where = `${c.place ? `${places.get(c.place)} の` : ""}${SLOT_NAME[c.slot]}`;
    const found = findImage(artworks, c.ref);
    for (const p of blockers(found, c.slot)) problems.push(`${where}:${p}`);
    if (found) for (const p of cautions(found, c.slot, title, author)) notes.push(`${where}:${p}`);
  }
  if (problems.length) throw new Error(`本に入れられない画像があります。「表紙・挿絵」で選び直してください。\n${problems.join("\n")}`);
  if (b.cover) notes.push("表紙:絵の中の題名と著者名の字が正しいか、目で確かめてください(画像のモデルは字を間違えることがあります)");

  const { art, refs } = bookArtOfEuros(b);
  const load = async (file: string) => {
    const r = refs.get(file);
    const c = r && findImage(artworks, r.ref);
    if (!r || !c) throw new Error("画像が見つかりません");
    const png = await eurosImage(r.ref.artworkId, c.image.file);
    return toJpeg(r.gray ? await toGrayscale(png) : png);
  };
  return { art, load, cautions: notes };
}
