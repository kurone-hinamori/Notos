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

/** ブラウザーから Ollama に頼む前に確かめること(だめなら例外にする) */
let beforeRequest: (method: string) => void = () => undefined;
export const setBeforeRequest = (f: typeof beforeRequest) => void (beforeRequest = f);

/** この PC の Ollama・ComfyUI とやり取りする。ブラウザーでは、PC の Notos に中継してもらう */
export const localFetch: typeof fetch = isWeb
  ? async (input, init) => {
      const method = init?.method ?? "GET";
      beforeRequest(method);
      const type = new Headers(init?.headers).get("Content-Type");
      return fetch("/api/proxy", {
        method,
        body: init?.body,
        signal: init?.signal,
        headers: { "x-notos-url": String(input), ...(type ? { "Content-Type": type } : {}) },
      });
    }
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
