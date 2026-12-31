import { test } from "node:test";
import assert from "node:assert/strict";
import JSZip from "jszip";
import { buildEpub, requireTitle, type Book } from "../src/lib/epub.ts";
import { saveFile } from "../src/lib/platform.ts";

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
  for (const title of ["", " ", "　", " \n\t　", "\u0000"]) {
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

test("あらすじが空なら dc:description を書かない", async () => {
  for (const synopsis of ["", " \n"]) assert.ok(!(await read(book({ synopsis }), "content.opf")).includes("dc:description"));
  assert.ok((await read(book(), "content.opf")).includes("<dc:description>あらすじ</dc:description>"));
});

test("XML に書けない文字だけを除く", async () => {
  const page = await read(book({ chapters: [{ key: "ch0", heading: "第1章", body: "あ\u0000\u000bい\ud800う\uffffえ\t𠮷野家😀" }] }), "chapter1.xhtml");
  assert.ok(page.includes("<p>あいうえ\t𠮷野家😀</p>"));
});
