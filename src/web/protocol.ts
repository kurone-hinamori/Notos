import type { ArtJob, GachaRun, Job, Pull, RunState } from "../hooks";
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
  | { m: "gachaReset"; keys: string[]; pulls: Pull[] };

export type ToHost =
  | { t: "hello" }
  /** 作品と設定の変更。docId は変更した作品(開いている作品が変わっていたら、作品の変更は当てない) */
  | { t: "edit"; n: number; docId?: string; ops: Op[] }
  | { t: "call"; n: number; call: Call };

export type ToClient =
  /** PC の Notos が起動し直した。hello からやり直す */
  | { t: "again" }
  | { t: "full"; rev: number; state: Shared }
  | { t: "patch"; rev: number; ops: Op[] }
  /** edit・call の結果。結果より先に、その変更を含む patch が届く */
  | { t: "done"; n: number; error?: string };

/** ブラウザーからは変えられない設定(外から Web 版を止めたり、つなぎ先を変えたりしないため) */
export const PC_ONLY_SETTINGS = ["web", "webPort", "webUser", "ollamaUrl", "comfyUrl"];
