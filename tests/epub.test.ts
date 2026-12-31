import { test } from "node:test";
import assert from "node:assert/strict";
import JSZip from "jszip";
import { buildEpub, novelBook, requireTitle, type Book } from "../src/lib/epub.ts";
import { saveFile } from "../src/lib/platform.ts";
import { epubFileName, saveEpub } from "../src/lib/saveEpub.ts";
import { BLANK_CONCEPT, createStory } from "../src/lib/storage.ts";

const book = (more: Partial<Book> = {}): Book => ({
  title: "題",
  tagline: "",
  author: "著者",
  synopsis: "あらすじ",
  chapters: [{ key: "ch0", heading: "第1章", body: "本文。" }],
  appendix: [],
  ...more,
});
const read = async (b: Book, file: string) => (await JSZip.loadAsync(await buildEpub(b))).file(`OEBPS/${file}`)!.async("string");

test("題名が空・空白だけなら、入力する場所を知らせて EPUB の書き出しを止める", async () => {
  for (const title of ["", " ", "　", " \n\t　", "\u0000", " \u000b\u001f　"]) {
    assert.throws(() => requireTitle(title, "「概要」タブの「タイトル」"), /題名が空のため.*「概要」タブの「タイトル」に題名を入力/, JSON.stringify(title));
    await assert.rejects(buildEpub(book({ title })), /題名が空のため/, JSON.stringify(title));
  }
  assert.doesNotThrow(() => requireTitle(" 題 ", "「概要」タブの「タイトル」"));
});

test("題名が空なら、保存先を選んでいてもファイルに書かない", async (t) => {
  const g = globalThis as unknown as { tauriSave?: unknown; tauriWriteFile?: unknown };
  t.after(() => {
    delete g.tauriSave;
    delete g.tauriWriteFile;
  });
  const written: string[] = [];
  g.tauriSave = async () => "C:/本/前に書き出した本.epub";
  g.tauriWriteFile = async (path: string) => void written.push(path);
  const save = (title: string) => saveFile("本.epub", { name: "EPUB", extensions: ["epub"] }, () => buildEpub(book({ title })));
  await assert.rejects(save("　"), /題名が空のため/);
  assert.deepEqual(written, []);
  // 題名があれば、今までどおり書く
  assert.equal(await save("題"), "保存しました:C:/本/前に書き出した本.epub");
  assert.deepEqual(written, ["C:/本/前に書き出した本.epub"]);
});

test("題名が空なら、画像の確認も保存先を選ぶ画面も出さずに止める", async (t) => {
  const g = globalThis as unknown as { tauriSave?: unknown; tauriWriteFile?: unknown };
  t.after(() => {
    delete g.tauriSave;
    delete g.tauriWriteFile;
  });
  const calls: string[] = [];
  g.tauriSave = async (o: { defaultPath: string }) => (calls.push(`save ${o.defaultPath}`), "C:/本/本.epub");
  g.tauriWriteFile = async () => void calls.push("write");
  const run = (title: string, go = true) =>
    saveEpub(title, "「概要」タブの「タイトル」", async () => {
      calls.push("prepare");
      return go ? () => buildEpub(book({ title })) : null;
    });
  for (const title of ["", "　", "\u0000\u000b"]) await assert.rejects(run(title), /「概要」タブの「タイトル」に題名を入力/);
  assert.deepEqual(calls, []);
  // 確認で取りやめたら、保存先を選ぶ画面を出さない
  assert.equal(await run("題", false), null);
  assert.deepEqual(calls.splice(0), ["prepare"]);
  assert.equal(await run("題"), "保存しました:C:/本/本.epub");
  assert.deepEqual(calls, ["prepare", "save 題.epub", "write"]);
});

test("保存するファイル名の候補から、制御文字とファイル名に使えない文字を除く", () => {
  assert.equal(epubFileName("夜の\u0000図\u001f書\n館\u007f"), "夜の図書館.epub");
  assert.equal(epubFileName('a/b:c?"d"'), "a_b_c__d_.epub");
  // 80字で切るところに絵文字があっても、半分だけ残さない
  assert.equal(epubFileName(`${"あ".repeat(79)}😀`), `${"あ".repeat(79)}.epub`);
});

test("あらすじが空なら dc:description を書かない", async () => {
  for (const synopsis of ["", " \n"]) assert.ok(!(await read(book({ synopsis }), "content.opf")).includes("dc:description"));
  assert.ok((await read(book(), "content.opf")).includes("<dc:description>あらすじ</dc:description>"));
});

test("XML に書けない文字だけを除く", async () => {
  const page = await read(book({ chapters: [{ key: "ch0", heading: "第1章", body: "あ\u0000\u000bい\ud800う\uffffえ\t𠮷野家😀" }] }), "chapter1.xhtml");
  assert.ok(page.includes("<p>あいうえ\t𠮷野家😀</p>"));
});

test("題名・著者名・あらすじ・設定資料からも、XML に書けない文字を除く", async () => {
  const s = createStory({ ...BLANK_CONCEPT, title: "図\u0000形の本", synopsis: "あら\u000bすじ" }, [], "");
  s.chapters = [{ title: "始\u0001まり", plan: "", beats: [], body: "本文。", sceneDone: 1, digest: "", proofread: true, issues: [] }];
  s.bible = { ...s.bible, generated: true, worldview: "三角\u0002の国", places: [{ name: "広\u0003場", description: "国の\u0004中央", notes: "" }] };
  const zip = await JSZip.loadAsync(await buildEpub(novelBook(s, "著\u0005者", true)));
  const text = async (file: string) => zip.file(`OEBPS/${file}`)!.async("string");
  for (const f of Object.values(zip.files).filter((x) => !x.dir)) assert.doesNotMatch(await f.async("string"), /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/, f.name);
  const opf = await text("content.opf");
  for (const want of ["<dc:title>図形の本<", "<dc:creator>著者<", "<dc:description>あらすじ<"]) assert.ok(opf.includes(want), want);
  assert.ok((await text("nav.xhtml")).includes("始まり</a>"));
  assert.ok((await text("bible1.xhtml")).includes("三角の国"));
  assert.ok((await text("bible2.xhtml")).includes("<h3>広場</h3>\n<p>国の中央</p>"));
});

test("著者名が空・空白や制御文字だけなら Notos にする", async () => {
  for (const author of ["", "　", "\u0000", " \u000b "]) assert.ok((await read(book({ author }), "content.opf")).includes("<dc:creator>Notos</dc:creator>"), JSON.stringify(author));
});
