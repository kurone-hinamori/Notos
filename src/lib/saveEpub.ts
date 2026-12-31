import { printable, requireTitle } from "./epub";
import { saveFile } from "./platform";

/** 保存するファイル名の候補。ファイル名に使えない文字と制御文字を除く */
export function epubFileName(title: string): string {
  const safe = printable(title.replace(/[\\/:*?"<>|]/g, "_").slice(0, 80)).replace(/\p{Cc}/gu, "");
  return `${safe || "notos"}.epub`;
}

/**
 * EPUB をファイルに保存する。題名が空なら、画像の確認や保存先を選ぶ画面を出す前に止める(すでにあるファイルも変えない)。
 * prepare は画像などを用意して中身を作る関数を返す。利用者が取りやめたら null を返す
 */
export async function saveEpub(title: string, titlePlace: string, prepare: () => Promise<(() => Promise<Uint8Array>) | null>): Promise<string | null> {
  requireTitle(title, titlePlace);
  const make = await prepare();
  return make && saveFile(epubFileName(title), { name: "EPUB", extensions: ["epub"] }, make);
}
