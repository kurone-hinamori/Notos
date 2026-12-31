import { test } from "node:test";
import assert from "node:assert/strict";
import { blockers, bookArtOfEuros, candidates, cautions, chosenRefs, findImage, hasBookImages, isSpread, usable, type EurosArtImage, type EurosArtwork } from "../src/lib/euros.ts";

const ok = { ok: true, reasons: [] };
const img = (id: string, more: Partial<EurosArtImage> = {}): EurosArtImage => ({ id, file: `sheets/${id}.png`, width: 1600, height: 2560, createdAt: `2026-12-2${id.length}`, commercial: ok, ...more });

const artworks: EurosArtwork[] = [
  { id: "c1", purpose: "cover", notos: { storyId: "other" }, images: [img("a"), img("bb", { commercial: { ok: false, reasons: ["turbo"] } }), img("ccc", { commercial: undefined })] },
  { id: "c2", purpose: "cover", notos: { storyId: "s1" }, images: [img("d"), img("e", { imported: true })] },
  { id: "i1", purpose: "illustration", images: [img("f")] },
  { id: "x1", images: [img("g")] },
  { id: "p1", purpose: "promo", images: [img("h")] },
];

test("販売の印があり、受け取ったものでない画像だけを使う", () => {
  assert.equal(usable(img("a")), true);
  assert.equal(usable(img("a", { commercial: { ok: false } })), false);
  assert.equal(usable(img("a", { commercial: undefined })), false);
  assert.equal(usable(img("a", { imported: true })), false);
});

test("候補は用途が合う使える画像だけで、この物語の作品が先", () => {
  assert.deepEqual(
    candidates(artworks, "cover", "s1").map((c) => c.image.id),
    ["d", "a"],
  );
  assert.deepEqual(candidates(artworks, "scene", "s1").map((c) => c.image.id), ["f"]);
  assert.deepEqual(candidates(artworks, "front", "s1"), []);
});

test("本に入れられない理由", () => {
  assert.match(blockers(undefined, "cover")[0], /見つかりません/);
  assert.deepEqual(blockers(findImage(artworks, { artworkId: "c1", imageId: "a" }), "cover"), []);
  assert.match(blockers(findImage(artworks, { artworkId: "c1", imageId: "bb" }), "cover")[0], /販売に使えません:turbo/);
  assert.match(blockers(findImage(artworks, { artworkId: "c1", imageId: "ccc" }), "cover")[0], /印がありません/);
  assert.match(blockers(findImage(artworks, { artworkId: "c2", imageId: "e" }), "cover")[0], /受け取った/);
  assert.match(blockers(findImage(artworks, { artworkId: "i1", imageId: "f" }), "cover")[0], /用途/);
});

test("表紙の題名・著者名は、頼んだ文字の記録を空白と改行を除いて比べる", () => {
  const cover = (texts?: EurosArtImage["texts"], more: Partial<EurosArtImage> = {}) => ({ artwork: artworks[0], image: img("a", { texts, ...more }) });
  const both = [
    { role: "title" as const, text: "宮廷の\n騎士" },
    { role: "author" as const, text: "山田 太郎" },
  ];
  assert.deepEqual(cautions(cover(both), "cover", "宮廷の騎士", "山田太郎"), []);
  assert.match(cautions(cover(both), "cover", "宮廷の騎士団", "山田太郎")[0], /題名が物語と違います/);
  assert.match(cautions(cover(both), "cover", "宮廷の騎士", "別の人")[0], /著者名が違います/);
  assert.match(cautions(cover(undefined), "cover", "宮廷の騎士", "")[0], /記録がありません/);
  assert.match(cautions(cover(both, { width: 1536, height: 1536 }), "cover", "宮廷の騎士", "山田太郎")[0], /1:1.6/);
  assert.match(cautions(cover(both, { nsfw: true }), "cover", "宮廷の騎士", "山田太郎")[0], /NSFW/);
  // 挿絵では題名を比べない
  assert.deepEqual(cautions({ artwork: artworks[2], image: img("f") }, "scene", "宮廷の騎士", ""), []);
});

test("見開きの口絵は、横長でないとき・小さいときに知らせる", () => {
  const front = (more: Partial<EurosArtImage>) => ({ artwork: { id: "f1", purpose: "frontispiece" as const }, image: img("a", more) });
  const notes = (more: Partial<EurosArtImage>) => cautions(front(more), "front", "題", "著者");
  assert.deepEqual(notes({ spread: true, width: 2400, height: 1920 }), []);
  assert.match(notes({ spread: true, width: 1200, height: 1920 }).join(), /^見開きの絵なのに横長ではありません\(1200×1920\)$/);
  assert.match(notes({ spread: true, width: 2400, height: 2400 }).join(), /横長ではありません/);
  assert.match(notes({ spread: true, width: 1200, height: 960 }).join(), /^見開きの絵としては小さめです\(1200×960。目安は 2400×1920\)$/);
  // 片方の辺だけが足りないときも知らせる
  assert.match(notes({ spread: true, width: 2400, height: 1800 }).join(), /^見開きの絵としては小さめです\(2400×1800。/);
  assert.match(notes({ spread: true, width: 2000, height: 1920 }).join(), /^見開きの絵としては小さめです\(2000×1920。/);
  // spread のない画像・false の画像は、大きさによらず今までどおり
  assert.deepEqual(notes({ width: 1200, height: 1920 }), []);
  assert.deepEqual(notes({ width: 600, height: 480 }), []);
  assert.deepEqual(notes({ spread: false, width: 600, height: 480 }), []);
  assert.equal(isSpread(img("a", { spread: true })), true);
  assert.equal(isSpread(img("a")), false);
  // artwork.json の値はそのまま届くので、true 以外は見開きと扱わない
  for (const value of ["true", "false", 1, 0, null, {}, []]) {
    const more = { spread: value as unknown as boolean, width: 600, height: 480 };
    assert.equal(isSpread(img("a", more)), false, JSON.stringify(value));
    assert.deepEqual(notes(more), [], JSON.stringify(value));
  }
  // 見開きも口絵の候補に出る
  const c = front({ spread: true, width: 2400, height: 1920 });
  assert.deepEqual(candidates([{ ...c.artwork, images: [c.image] }], "front", "s1").map((x) => x.image.spread), [true]);
});

test("EPUB の形にする。挿絵だけ白黒", () => {
  const b = {
    cover: { artworkId: "c2", imageId: "d" },
    front: [],
    heads: {},
    scenes: { ch0: [{ scene: 1, ref: { artworkId: "i1", imageId: "f" } }] },
  };
  assert.equal(hasBookImages(b), true);
  assert.equal(hasBookImages({ front: [], heads: {}, scenes: { ch0: [] } }), false);
  assert.equal(chosenRefs(b).length, 2);
  const { art, refs } = bookArtOfEuros(b);
  assert.equal(art.cover, "e-c2-d");
  assert.deepEqual(art.scenes.ch0, [{ scene: 1, file: "e-i1-f-g" }]);
  assert.equal(refs.get("e-c2-d")?.gray, false);
  assert.equal(refs.get("e-i1-f-g")?.gray, true);
});

test("選んだ Euros の画像が EPUB に入る(表紙・口絵・章扉・挿絵の場所)", async () => {
  const { buildEpub } = await import("../src/lib/epub.ts");
  const { default: JSZip } = await import("jszip");
  const ref = (imageId: string) => ({ artworkId: "w1", imageId });
  const { art, refs } = bookArtOfEuros({ cover: ref("c"), front: [ref("f")], heads: { ch0: ref("h") }, scenes: { ch0: [{ scene: 0, ref: ref("s") }] } });
  const loaded: string[] = [];
  const book = { title: "題", tagline: "", author: "著者", synopsis: "", chapters: [{ key: "ch0", heading: "第1章", body: "一つ目。\n\n二つ目。" }], appendix: [] };
  const bytes = await buildEpub(book, art, async (file) => {
    loaded.push(`${file}:${refs.get(file)?.gray}`);
    return new Uint8Array([0xff, 0xd8, 0xff]);
  });
  const zip = await JSZip.loadAsync(bytes);
  assert.deepEqual(loaded.sort(), ["e-w1-c:false", "e-w1-f:false", "e-w1-h:false", "e-w1-s-g:true"]);
  const opf = await zip.file("OEBPS/content.opf")!.async("string");
  assert.match(opf, /id="img-e-w1-c" href="images\/e-w1-c.jpg" media-type="image\/jpeg" properties="cover-image"/);
  const read = (name: string) => zip.file(`OEBPS/${name}.xhtml`)!.async("string");
  // 絵は絵だけのページ(html.art)にする。章扉は見出しの前、挿絵は1つ目の場面のあと
  const spine = [...opf.matchAll(/<itemref idref="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(spine, ["coverpage", "titlepage", "front1", "chapter1", "chapter1-2", "chapter1-3", "chapter1-4", "colophon"]);
  for (const [name, file] of [["cover", "e-w1-c"], ["front1", "e-w1-f"], ["chapter1", "e-w1-h"], ["chapter1-3", "e-w1-s-g"]]) {
    const page = await read(name);
    assert.match(page, /<html [^>]*class="art"/, name);
    assert.ok(page.includes(`<body>\n<div class="illust"><img src="images/${file}.jpg" alt=""/></div>\n</body>`), name);
  }
  const [first, second] = [await read("chapter1-2"), await read("chapter1-4")];
  assert.ok(first.indexOf("chapter-head") > 0 && first.indexOf("chapter-head") < first.indexOf("一つ目"));
  assert.ok(second.includes("二つ目") && !second.includes("chapter-head"));
  for (const page of [first, second]) assert.ok(!page.includes("<img") && !page.includes('class="art"'));
  // 目次には章を1回だけ出し、章の最初のページを開く
  assert.deepEqual([...(await read("nav")).matchAll(/href="(chapter[^"]+)"/g)].map((m) => m[1]), ["chapter1.xhtml"]);
  // 縦書きでは幅が中身で決まるので、絵のページは html から順に幅を決める(横長の絵が切れないように)
  const css = await zip.file("OEBPS/style.css")!.async("string");
  assert.match(css, /\.illust img \{ width: auto; height: auto; max-width: 100%; max-height: 100%; \}/);
  assert.match(css, /html\.art, html\.art body \{ box-sizing: border-box; width: 100%;/);
  assert.match(css, /html\.art \.illust \{ width: 100%; \}/);
});

test("挿絵のない章は1つのページのまま。末尾の挿絵の後に空のページを作らない", async () => {
  const { buildEpub } = await import("../src/lib/epub.ts");
  const { default: JSZip } = await import("jszip");
  const chapters = [
    { key: "ch0", heading: "第1章", body: "一つ目。\n\n二つ目。" },
    { key: "ch1", heading: "第2章", body: "本文。\n\n" },
    { key: "ch2", heading: "第3章", body: "" },
  ];
  // ch1 の2枚目は、もうない場面の挿絵(最後に残す)
  const art = { front: [], heads: {}, scenes: { ch1: [{ scene: 0, file: "a" }, { scene: 5, file: "b" }] } };
  const zip = await JSZip.loadAsync(await buildEpub({ title: "題", tagline: "", author: "", synopsis: "", chapters, appendix: [] }, art, async () => new Uint8Array([0xff])));
  const pages = Object.keys(zip.files).filter((f) => /chapter/.test(f)).map((f) => f.replace("OEBPS/", ""));
  assert.deepEqual(pages, ["chapter1.xhtml", "chapter2.xhtml", "chapter2-2.xhtml", "chapter2-3.xhtml", "chapter3.xhtml"]);
  const one = await zip.file("OEBPS/chapter1.xhtml")!.async("string");
  assert.ok(one.includes('<h1 class="chapter-head">第1章</h1>\n<p>一つ目。</p>\n<p class="sb">&#160;</p>\n<p>二つ目。</p>'));
  assert.ok((await zip.file("OEBPS/chapter2-3.xhtml")!.async("string")).includes("images/b.jpg"));
  assert.ok((await zip.file("OEBPS/chapter3.xhtml")!.async("string")).includes("第3章</h1>"));
});
