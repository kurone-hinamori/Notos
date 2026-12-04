import { save } from "@tauri-apps/plugin-dialog";
import { writeFile } from "@tauri-apps/plugin-fs";
import { fetch as tauriFetch } from "@tauri-apps/plugin-http";

/** PC のアプリではなく、外出先のブラウザーで開いている */
export const isWeb = !("__TAURI_INTERNALS__" in window);

export async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(path);
  if (!res.ok) throw new Error((await res.text().catch(() => "")) || `PC の Notos から読み込めませんでした(${res.status})`);
  return (await res.json()) as T;
}

/** この PC の Ollama・ComfyUI とやり取りする。ブラウザーからはモデルの一覧だけを、PC の Notos に中継してもらう(生成は PC の画面が行う) */
export const localFetch: typeof fetch = isWeb
  ? async (input, init) => fetch("/api/proxy", { method: init?.method ?? "GET", body: init?.body, signal: init?.signal, headers: { "x-notos-url": String(input) } })
  : (tauriFetch as typeof fetch);

/** ファイルに保存する。保存したら知らせる文を、取りやめたら null を返す */
export async function saveFile(name: string, filter: { name: string; extensions: string[] }, make: () => Promise<Uint8Array>): Promise<string | null> {
  if (!isWeb) {
    const path = await save({ defaultPath: name, filters: [filter] });
    if (!path) return null;
    await writeFile(path, await make());
    return `保存しました:${path}`;
  }
  const url = URL.createObjectURL(new Blob([(await make()) as BlobPart], { type: "application/octet-stream" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return `この端末にダウンロードしました:${name}`;
}
