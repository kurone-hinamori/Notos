import type { ArtJob, GachaRun, Job, Pull, RunState } from "../hooks";
import type { AssistRun, AssistTask } from "../lib/assist";
import type { ConceptRequest } from "../lib/prompts";
import type { Doc, Settings } from "../types";
import type { Op } from "./sync";

/** PC の Notos と、ブラウザーで開いた画面とで共有する状態 */
export interface Shared {
  version: string;
  doc: Doc | null;
  settings: Settings;
  run: RunState;
  art: ArtJob | null;
  gacha: Record<string, GachaRun>;
  assist: Record<string, AssistRun>;
}

/** ブラウザーから PC に頼めること */
export type Call =
  | { m: "open"; id: string }
  | { m: "adopt"; doc: Doc }
  | { m: "remove"; id: string }
  | { m: "flush" }
  | { m: "execute"; jobs: Job[] }
  | { m: "stop" }
  | { m: "stopArt" }
  | { m: "gachaPull"; key: string; req: ConceptRequest; forbidden: string }
  | { m: "gachaStop"; key: string }
  | { m: "gachaReset"; keys: string[]; pulls: Pull[] }
  | { m: "assistStart"; key: string; task: AssistTask }
  | { m: "assistStop"; key: string };

/** 頼んだら結果を待たない操作。切れていたら預かって、つながったときに送る */
export const BACKGROUND: Call["m"][] = ["execute", "stop", "stopArt", "gachaPull", "gachaStop", "gachaReset", "assistStart", "assistStop"];

export type ToHost =
  /** つなぐ。前に受け取った所が分かれば、その後の差分だけを受け取る */
  | { t: "hello"; session?: string; rev?: number }
  /** つながっているか確かめる */
  | { t: "ping" }
  /** 作品と設定の変更。docId は変更した作品(開いている作品が変わっていたら、作品の変更は当てない) */
  | { t: "edit"; n: number; docId?: string; ops: Op[] }
  /** id は操作ごとに決まる番号。届いたか分からず送り直しても、1回だけ行う */
  | { t: "call"; n: number; id: string; call: Call };

export type ToClient =
  /** PC の Notos が起動し直した。hello からやり直す */
  | { t: "again" }
  | { t: "pong" }
  | { t: "full"; session: string; rev: number; state: Shared }
  /** 前の続き */
  | { t: "resume"; rev: number; ops: Op[][] }
  | { t: "patch"; rev: number; ops: Op[] }
  /** edit・call の結果。結果より先に、その変更を含む patch が届く */
  | { t: "done"; n: number; error?: string };

/** ブラウザーからは変えられない設定(外から Web 版を止めたり、つなぎ先を変えたりしないため) */
export const PC_ONLY_SETTINGS = ["web", "webPort", "webUser", "ollamaUrl", "comfyUrl"];
