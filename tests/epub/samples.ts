// 公式の検査(EPUBCheck)にかける試験用の EPUB を、アプリの書き出しと同じ関数で作る(CI の epubcheck で使う)。
// 使い方: npm run epub:samples -- <出力先のフォルダー>
// 絵は、人物のいない図形だけの JPEG(images/)
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { bookArtOf, type BookArt } from "../../src/lib/art.ts";
import { anthologyBook, buildEpub, novelBook, type Book } from "../../src/lib/epub.ts";
import { bookArtOfEuros } from "../../src/lib/euros.ts";
import { BLANK_CONCEPT, createAnthology, createEpisode, createStory } from "../../src/lib/storage.ts";
import type { ArtItem, ArtKind, Bible, Chapter, CharacterSheet, Story } from "../../src/types.ts";

const out = process.argv[2];
if (!out) throw new Error("出力先のフォルダーを指定してください");

const jpeg = (name: string) => readFile(new URL(`./images/${name}.jpg`, import.meta.url)).then((b) => new Uint8Array(b));
const IMAGES = { page: await jpeg("page"), spread: await jpeg("spread"), gray: await jpeg("gray") };

const chapter = (title: string, body: string, more: Partial<Chapter> = {}): Chapter => ({ title, plan: "", beats: [], body, sceneDone: 0, digest: "", proofread: true, issues: [], ...more });

const person: CharacterSheet = {
  name: "試験 太郎",
  reading: "しけん たろう",
  role: "案内役 <A&B>",
  age: "20",
  appearance: "",
  personality: "落ち着いている",
  speech: "",
  background: "",
  relations: "",
  notes: "",
};
const bible = (): Bible => ({
  generated: true,
  premise: "図形の国の話",
  worldview: "三角と四角が暮らす",
  style: "",
  timeline: "12年 橋ができる",
  characters: [person],
  places: [{ name: "丸い広場", description: "国の中央", notes: "夜は閉まる" }],
  items: [{ name: "定規", description: "長さを測る", notes: "" }],
  terms: [{ name: "直角", description: "90度", notes: "" }],
  rubies: [{ word: "定規", ruby: "じょうぎ" }],
});

// ルビ・傍点・縦中横・エスケープの要る文字・場面の区切り・XML に書けない制御文字を含む
const BODY = `試験太郎は定規を持って橋を渡った。12時だった。
「急げ!!」と｜三角《さんかく》が言った。《《まっすぐ》》に進む。

記号の <b> & "引用" も、そのまま文字として出る。\u000b本当!?

◇
最後の場面。100年が過ぎた。`;

function novel(more: Partial<Story> = {}): Story {
  const s = createStory({ ...BLANK_CONCEPT, title: "試験の本 <1> & 2", tagline: "図形だけの本", synopsis: "定規を持って橋を渡る。" }, [], "試験 著者");
  return { ...s, bible: bible(), chapters: [chapter("始まり", BODY), chapter("本文のない章", ""), chapter("終わり", "一つ目。\n\n二つ目。\n\n三つ目。")], ...more };
}

/** 題名と本文のほかは何も入力していない本 */
const bare = { ...createStory({ ...BLANK_CONCEPT, title: "題" }, [], ""), chapters: [chapter("", "本文。")] };

const ref = (imageId: string) => ({ artworkId: "shapes", imageId });
/** 表紙・見開きと1ページの口絵・章扉・挿絵(同じ場面に2枚、本文のない章、本文の最後)のある本 */
const euros = bookArtOfEuros({
  cover: ref("cover"),
  front: [ref("spread"), ref("front")],
  heads: { ch0: ref("head0"), ch1: ref("head1") },
  scenes: {
    ch0: [{ scene: 0, ref: ref("a") }, { scene: 0, ref: ref("b") }],
    ch1: [{ scene: 0, ref: ref("c") }],
    ch2: [{ scene: 1, ref: ref("d") }, { scene: 9, ref: ref("e") }],
  },
}).art;

/** 前に Notos で作った画像の本(Euros の画像を選んでいないとき) */
const item = (kind: ArtKind, more: Partial<ArtItem> = {}) => {
  const file = `0${kind}`;
  return { id: kind, kind, title: "", prompt: "", characters: [], images: [{ file, seed: 1, prompt: "", width: 1600, height: 2560, createdAt: "" }], chosen: file, ...more } as ArtItem;
};
const own = bookArtOf({
  items: [item("cover"), item("frontispiece"), item("map"), item("chapter", { place: "ch0" }), item("illustration", { place: "ch0", scene: 1 })],
} as Parameters<typeof bookArtOf>[0]);

function anthology(format: "anthology" | "kakuyomu") {
  const a = createAnthology({ title: "試験の短編集", keywords: [], note: "", author: "試験 著者", episodes: 0, scenes: 2, charsPerScene: 100, mode: "series", world: "", cast: [], shared: {}, genre: "", format });
  a.episodes = ["一", "二"].map((n) => ({
    ...createEpisode(a),
    id: `ep${n === "一" ? 1 : 2}`,
    title: `話${n}`,
    bible: bible(),
    chapters: [chapter("", BODY, { sceneTitles: ["橋", ""] })],
  }));
  return a;
}
const episodeArt = bookArtOfEuros({ front: [], heads: { ep1: ref("head") }, scenes: { ep2: [{ scene: 0, ref: ref("a") }] } }).art;

const books: Record<string, [Book, BookArt?]> = {
  "novel-no-art": [novelBook(novel(), "試験 著者", true)],
  "novel-bare": [novelBook(bare, "", false)],
  "novel-euros-art": [novelBook(novel(), "試験 著者", true), euros],
  "novel-own-art": [novelBook(novel(), "試験 著者", false), own],
  "anthology-no-art": [anthologyBook(anthology("anthology"), "試験 著者", true)],
  "kakuyomu-art": [anthologyBook(anthology("kakuyomu"), "試験 著者", false), episodeArt],
};

await mkdir(out, { recursive: true });
for (const [name, [book, art]] of Object.entries(books)) {
  // 挿絵(-g)は白黒、見開きの口絵は横長の絵にする
  const load = async (file: string) => (file.endsWith("-g") ? IMAGES.gray : file.includes("spread") ? IMAGES.spread : IMAGES.page);
  const bytes = await buildEpub(book, art, load);
  await writeFile(join(out, `${name}.epub`), bytes);
  console.log(`${name}.epub ${bytes.length} bytes`);
}
