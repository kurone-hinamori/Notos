import JSZip from "jszip";
import type { Anthology, Bible, Story } from "../types";
import { rubiedPostsOf, rubyRulesOf } from "./anthology";
import type { BookArt } from "./art";
import { isNoIndentLine, parseNotation, withRubies } from "./notation";

/** EPUB にする本の中身(長編・短編集の共通形式) */
export interface Book {
  title: string;
  tagline: string;
  author: string;
  synopsis: string;
  /** key は挿絵の場所の指定(話の id または ch{章の番号}) */
  chapters: { key: string; heading: string; body: string }[];
  appendix: { title: string; html: string }[];
}

const NO_ART: BookArt = { front: [], heads: {}, scenes: {} };
const imageTag = (file: string) => `<div class="illust"><img src="images/${file}.jpg" alt=""/></div>`;

/** XML に書けない文字(制御文字など)。1つでもあると、そのページが開けなくなる */
const NOT_XML = /[^\t\n\r\u{20}-\u{D7FF}\u{E000}-\u{FFFD}\u{10000}-\u{10FFFF}]/gu;

/** 本に出せる文字だけにする。空かどうかは、これを通してから確かめる */
export const printable = (s: string) => s.replace(NOT_XML, "");

const esc = (s: string) =>
  printable(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** 縦書き用に、2桁の半角数字と「!!」「!?」を縦中横にする。 */
function inline(text: string): string {
  return esc(text)
    .replace(/(?<![0-9])[0-9]{2}(?![0-9])/g, '<span class="tcy">$&</span>')
    .replace(/(?<![!?])[!?]{2}(?![!?])/g, '<span class="tcy">$&</span>');
}

/** カクヨム記法をルビ・傍点にする */
function richInline(text: string): string {
  return parseNotation(text)
    .map((p) =>
      p.kind === "ruby"
        ? `<ruby>${inline(p.text)}<rt>${esc(p.ruby ?? "")}</rt></ruby>`
        : p.kind === "dots"
          ? `<span class="em">${inline(p.text)}</span>`
          : inline(p.text),
    )
    .join("");
}

/** 1つの XHTML にする中身。image は絵だけのページ */
type Part = { image: boolean; html: string };

/** 本文を段落にする。挿絵は絵だけのページにするので、そこで本文を分ける */
function paragraphs(body: string, images: { scene: number; file: string }[] = []): Part[] {
  const parts: Part[] = [];
  let out: string[] = [];
  let blank = false;
  let scene = 0;
  const flush = () => {
    if (out.length) parts.push({ image: false, html: out.join("\n") });
    out = [];
  };
  /** 絵を入れたら true */
  const imagesOf = (test: (s: number) => boolean) => {
    const list = images.filter((x) => test(x.scene));
    if (list.length) flush();
    parts.push(...list.map((x) => ({ image: true, html: imageTag(x.file) })));
    return list.length > 0;
  };
  for (const line of body.split("\n")) {
    if (!line.trim()) {
      if (!blank && (out.length || parts.length)) {
        // 絵を入れたところはページが変わるので、場面の区切りの空行はいらない
        if (!imagesOf((s) => s === scene)) out.push('<p class="sb">&#160;</p>');
        scene++;
      }
      blank = true;
      continue;
    }
    blank = false;
    const text = line.trim();
    out.push(`<p${isNoIndentLine(text) ? ' class="nd"' : ""}>${richInline(text)}</p>`);
  }
  // 本文を書き直して場面が減った場合も、絵は最後に残す
  imagesOf((s) => s >= scene);
  flush();
  return parts;
}

/** cls は html に付ける */
const xhtml = (title: string, body: string, cls = "") => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="ja" lang="ja"${cls ? ` class="${cls}"` : ""}>
<head>
<meta charset="UTF-8"/>
<title>${esc(title)}</title>
<link rel="stylesheet" type="text/css" href="style.css"/>
</head>
<body>
${body}
</body>
</html>`;

/** 絵だけのページ */
const imagePage = (title: string, html: string) => xhtml(title, html, "art");

const CSS = `@charset "UTF-8";
html {
  writing-mode: vertical-rl;
  -epub-writing-mode: vertical-rl;
  -webkit-writing-mode: vertical-rl;
}
body {
  font-family: serif;
  line-height: 1.8;
  margin: 0;
  padding: 0;
  text-align: justify;
  line-break: strict;
  -epub-line-break: strict;
  word-break: normal;
}
p { margin: 0; text-indent: 1em; }
p.nd { text-indent: 0; }
p.sb { text-indent: 0; margin: 0; }
.tcy { text-combine-upright: all; -webkit-text-combine: horizontal; -epub-text-combine: horizontal; }
.em { text-emphasis-style: filled sesame; -webkit-text-emphasis-style: filled sesame; -epub-text-emphasis-style: filled sesame; }
h1, h2 { font-weight: bold; margin: 0; line-height: 1.6; text-indent: 0; }
h1 { font-size: 1.5em; margin-left: 2em; }
h2 { font-size: 1.2em; margin-left: 1.5em; }
h3 { font-size: 1em; font-weight: bold; margin: 0 1em 0 0; text-indent: 0; }
.title-page { text-align: center; }
.title-page .main { font-size: 2em; font-weight: bold; margin-left: 2em; }
.title-page .sub { font-size: 1em; margin-left: 2em; }
.title-page .author { font-size: 1.2em; margin-left: 1em; }
.chapter-head { margin-left: 3em; }
.colophon { font-size: 0.9em; }
.colophon p { text-indent: 0; margin-left: 0.5em; }
.bible p { text-indent: 0; margin-left: 0.4em; }
ul.toc { list-style: none; padding: 0; margin: 0; }
.illust { page-break-before: always; page-break-after: always; text-align: center; text-indent: 0; margin: 0; }
.illust img { width: auto; height: auto; max-width: 100%; max-height: 100%; }
/* 絵だけのページ。縦書きでは幅が中身で決まり、絵の max-width: 100% が効かない(横長の絵の左が切れる)ので、html から順に幅を決める。
   ビューアーが html や body に余白を足しても、その内側に収まる(画面の幅の vw だと余白の分だけはみ出す)。
   -moz-available は、縦書きの幅では auto と同じ扱いになり 100% を打ち消すおそれがあるため書かない(Firefox では未確認) */
html.art, html.art body { box-sizing: border-box; width: 100%; width: -webkit-fill-available; width: stretch; }
html.art .illust { width: 100%; }
`;

function bibleSections(b: Bible): { title: string; html: string }[] {
  const dl = (rows: [string, string][]) =>
    rows
      .filter(([, v]) => v?.trim())
      .map(([k, v]) => `<p>${inline(`${k}:${v.trim()}`)}</p>`)
      .join("\n");
  const sections: { title: string; html: string }[] = [];
  const overview = dl([
    ["前提", b.premise],
    ["世界観", b.worldview],
    ["年表", b.timeline],
  ]);
  if (overview) sections.push({ title: "世界観", html: overview });
  if (b.characters.length)
    sections.push({
      title: "登場人物",
      html: b.characters
        .map(
          (c) =>
            `<h3>${inline(c.name)}${c.reading ? `(${inline(c.reading)})` : ""}</h3>\n` +
            dl([
              ["役割", c.role],
              ["年齢", c.age],
              ["外見", c.appearance],
              ["性格", c.personality],
              ["口調", c.speech],
              ["経歴", c.background],
              ["関係", c.relations],
              ["補足", c.notes],
            ]),
        )
        .join("\n"),
    });
  for (const [title, list] of [
    ["地名・場所", b.places],
    ["重要な品物", b.items],
    ["用語", b.terms],
  ] as const) {
    if (list.length)
      sections.push({
        title,
        html: list
          .map(
            (e) =>
              `<h3>${inline(e.name)}</h3>\n` +
              dl([
                ["", e.description],
                ["補足", e.notes],
              ]).replace(/<p>:/g, "<p>"),
          )
          .join("\n"),
      });
  }
  return sections;
}

export function novelBook(story: Story, author: string, includeBible: boolean): Book {
  const rules = rubyRulesOf(story);
  return {
    title: story.title,
    tagline: story.tagline,
    author,
    synopsis: story.synopsis,
    chapters: story.chapters.map((c, i) => ({ key: `ch${i}`, heading: `第${i + 1}章　${c.title}`, body: withRubies(c.body, rules) })),
    appendix: includeBible && story.bible.generated ? bibleSections(story.bible).map((s) => ({ title: `設定資料 ${s.title}`, html: s.html })) : [],
  };
}

/** 短編集を1冊にする。各話が1章になり、本文のない話は含めない。 */
export function anthologyBook(a: Anthology, author: string, includeBible: boolean): Book {
  const eps = a.episodes.map((e, i) => ({ e, n: i + 1 })).filter(({ e }) => e.chapters.some((c) => c.body.trim()));
  return {
    title: a.title,
    tagline: "",
    author,
    synopsis: eps.map(({ e, n }) => `第${n}話 ${e.title}`).join(" / "),
    chapters: eps.map(({ e, n }) => ({
      key: e.id,
      heading: `第${n}話　${e.title}`,
      // カクヨム連載は、各回のサブタイトルを見出しとして入れる
      body:
        a.format === "kakuyomu"
          ? rubiedPostsOf(a, e)
              .map((p, i) => `◇${p.title || `${i + 1}`}\n${p.body}`)
              .join("\n\n")
          : withRubies(e.chapters.map((c) => c.body).filter(Boolean).join("\n\n"), rubyRulesOf(e, a)),
    })),
    appendix: includeBible
      ? eps.flatMap(({ e, n }) =>
          e.bible.generated ? bibleSections(e.bible).map((s) => ({ title: `第${n}話 設定資料 ${s.title}`, html: s.html })) : [],
        )
      : [],
  };
}

/** 題名が空(空白だけも含む)なら、EPUB の書き出しを止める。place は題名を入力する場所 */
export function requireTitle(title: string, place: string): void {
  if (!printable(title).trim()) throw new Error(`題名が空のため、EPUB を書き出しませんでした。${place}に題名を入力してから、もう一度出力してください。`);
}

/** art を渡すと、load で読み込んだ JPEG を本に入れる */
export async function buildEpub(book: Book, art: BookArt = NO_ART, load?: (file: string) => Promise<Uint8Array>): Promise<Uint8Array> {
  // 題名が空の EPUB は決まりに反する。画面では保存先を選ぶ前に、入力する場所を添えて止める
  requireTitle(book.title, "「タイトル」の欄");
  const zip = new JSZip();
  zip.file("mimetype", "application/epub+zip", { compression: "STORE" });
  zip.file(
    "META-INF/container.xml",
    `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`,
  );

  type Page = { id: string; file: string; title: string; nav: boolean; html: string };
  const pages: Page[] = [];
  const author = printable(book.author).trim() || "Notos";

  if (art.cover) {
    pages.push({ id: "coverpage", file: "cover.xhtml", title: "表紙", nav: false, html: imagePage("表紙", imageTag(art.cover)) });
  }

  pages.push({
    id: "titlepage",
    file: "titlepage.xhtml",
    title: book.title,
    nav: false,
    html: xhtml(
      book.title,
      `<div class="title-page"><h1 class="main">${inline(book.title)}</h1>${
        book.tagline ? `<p class="sub">${inline(book.tagline)}</p>` : ""
      }<p class="author">${inline(author)}</p></div>`,
    ),
  });

  art.front.forEach((file, i) => {
    pages.push({ id: `front${i + 1}`, file: `front${i + 1}.xhtml`, title: book.title, nav: false, html: imagePage(book.title, imageTag(file)) });
  });

  book.chapters.forEach((c, i) => {
    const heading = c.heading;
    const head = art.heads[c.key];
    const parts = paragraphs(c.body, art.scenes[c.key]);
    // 見出しは最初の本文と同じページに置く
    const title = `<h1 class="chapter-head">${inline(heading)}</h1>\n`;
    if (parts[0] && !parts[0].image) parts[0].html = title + parts[0].html;
    else parts.unshift({ image: false, html: title });
    if (head) parts.unshift({ image: true, html: imageTag(head) });
    // 目次からは、章の最初のページ(章扉があれば章扉)を開く
    parts.forEach((p, n) => {
      const id = `chapter${i + 1}${n ? `-${n + 1}` : ""}`;
      pages.push({ id, file: `${id}.xhtml`, title: heading, nav: n === 0, html: (p.image ? imagePage : xhtml)(heading, p.html) });
    });
  });

  // 実際に本に入る章の画像だけを読み込む
  const files = new Set([
    ...(art.cover ? [art.cover] : []),
    ...art.front,
    ...book.chapters.flatMap((c) => [...(art.heads[c.key] ? [art.heads[c.key]] : []), ...(art.scenes[c.key] ?? []).map((x) => x.file)]),
  ]);
  if (files.size && !load) throw new Error("画像を読み込めません");
  for (const file of files) zip.file(`OEBPS/images/${file}.jpg`, await load!(file));
  const imageItems = [...files]
    .map((file) => `<item id="img-${file}" href="images/${file}.jpg" media-type="image/jpeg"${file === art.cover ? ' properties="cover-image"' : ""}/>`)
    .join("\n    ");

  book.appendix.forEach((sec, i) => {
    pages.push({
      id: `bible${i + 1}`,
      file: `bible${i + 1}.xhtml`,
      title: sec.title,
      nav: true,
      html: xhtml(sec.title, `<h2>${inline(sec.title)}</h2>
<div class="bible">${sec.html}</div>`),
    });
  });

  const now = new Date();
  const modified = now.toISOString().replace(/\.\d+Z$/, "Z");
  pages.push({
    id: "colophon",
    file: "colophon.xhtml",
    title: "奥付",
    nav: false,
    html: xhtml(
      "奥付",
      `<div class="colophon"><p>${inline(book.title)}</p><p>著者:${inline(author)}</p><p>${now.getFullYear()}年${
        now.getMonth() + 1
      }月${now.getDate()}日 作成</p><p>本書は Notos(ローカルLLM)で生成されました。</p></div>`,
    ),
  });

  // 空の dc:description は EPUB の決まりに反するので、あらすじがなければ書かない
  const synopsis = esc(book.synopsis).trim();
  const bookId = `urn:uuid:${crypto.randomUUID()}`;
  const manifest = pages
    .map((p) => `<item id="${p.id}" href="${p.file}" media-type="application/xhtml+xml"/>`)
    .join("\n    ");
  const spine = pages.map((p) => `<itemref idref="${p.id}"/>`).join("\n    ");

  zip.file(
    "OEBPS/content.opf",
    `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid" xml:lang="ja">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bookid">${bookId}</dc:identifier>
    <dc:title>${esc(book.title)}</dc:title>
    <dc:creator>${esc(author)}</dc:creator>
    <dc:language>ja</dc:language>${synopsis ? `\n    <dc:description>${synopsis}</dc:description>` : ""}
    <meta property="dcterms:modified">${modified}</meta>${art.cover ? `\n    <meta name="cover" content="img-${art.cover}"/>` : ""}
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="css" href="style.css" media-type="text/css"/>
    ${manifest}${imageItems ? `\n    ${imageItems}` : ""}
  </manifest>
  <spine toc="ncx" page-progression-direction="rtl">
    ${spine}
  </spine>
</package>`,
  );

  const navPages = pages.filter((p) => p.nav);
  zip.file(
    "OEBPS/nav.xhtml",
    xhtml(
      "目次",
      `<nav epub:type="toc" id="toc"><h1>目次</h1>\n<ol class="toc">${navPages
        .map((p) => `<li><a href="${p.file}">${esc(p.title)}</a></li>`)
        .join("\n")}</ol></nav>`,
    ),
  );
  zip.file(
    "OEBPS/toc.ncx",
    `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head><meta name="dtb:uid" content="${bookId}"/></head>
  <docTitle><text>${esc(book.title)}</text></docTitle>
  <navMap>
${navPages
  .map(
    (p, i) =>
      `    <navPoint id="np${i + 1}" playOrder="${i + 1}"><navLabel><text>${esc(p.title)}</text></navLabel><content src="${p.file}"/></navPoint>`,
  )
  .join("\n")}
  </navMap>
</ncx>`,
  );
  zip.file("OEBPS/style.css", CSS);
  for (const p of pages) zip.file(`OEBPS/${p.file}`, p.html);

  return zip.generateAsync({ type: "uint8array", mimeType: "application/epub+zip", compression: "DEFLATE" });
}
