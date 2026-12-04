import { isWeb } from "./platform";

/** ブラウザーで、どこまで読んだかをこの端末に残す(画面を閉じても続きから読めるように) */
export function readPlace(key: string): number | null {
  if (!isWeb) return null;
  try {
    const v = localStorage.getItem(`notos.place.${key}`);
    return v === null ? null : Number(v);
  } catch {
    return null;
  }
}

export function keepPlace(key: string, value: number) {
  if (!isWeb) return;
  try {
    localStorage.setItem(`notos.place.${key}`, String(value));
  } catch {
    // 残せなくても、読むことはできる
  }
}
