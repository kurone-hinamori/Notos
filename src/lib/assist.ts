import { createContext, useContext } from "react";
import type { Anthology, CharacterSheet, Entry, Settings } from "../types";
import { generateCast, generateEntries, generateKakuyomuInfo, generateSeriesTitles } from "./pipeline";

/** 連載の名前や登場人物の案など、短い生成。PC で行い、ブラウザーを閉じても続く */
export type AssistTask =
  | { kind: "titles"; opts: Parameters<typeof generateSeriesTitles>[1] }
  /** 作った掲載情報は、終わったときに作品へ入れる */
  | { kind: "kakuyomu"; docId: string; opts: Parameters<typeof generateKakuyomuInfo>[1] }
  /** docId があれば、世界観が空のときに、考えた世界観を作品へ入れる */
  | { kind: "cast"; docId?: string; opts: Parameters<typeof generateCast>[1] }
  | { kind: "entries"; opts: Parameters<typeof generateEntries>[1] };

export interface AssistRun {
  busy: boolean;
  error: string;
  titles?: string[];
  cast?: CharacterSheet[];
  world?: string;
  entries?: Entry[];
}

/** 生成して、画面に出す結果と、作品に入れる変更を返す */
export async function runAssist(settings: Settings, task: AssistTask, signal: AbortSignal): Promise<{ result: Partial<AssistRun>; docId?: string; apply?: (a: Anthology) => void }> {
  const empty = () => new Error("うまく生成できませんでした。もう一度引いてください。");
  switch (task.kind) {
    case "titles": {
      const titles = await generateSeriesTitles(settings, task.opts, signal);
      if (!titles.length) throw empty();
      return { result: { titles } };
    }
    case "kakuyomu": {
      const info = await generateKakuyomuInfo(settings, task.opts, signal);
      return { result: {}, docId: task.docId, apply: (a) => void (a.kakuyomu = { ...a.kakuyomu, ...info }) };
    }
    case "cast": {
      const r = await generateCast(settings, task.opts, signal);
      if (!r.characters.length) throw empty();
      return { result: { cast: r.characters, world: r.world }, docId: r.world ? task.docId : undefined, apply: (a) => void (a.world = a.world?.trim() ? a.world : r.world) };
    }
    case "entries": {
      const entries = await generateEntries(settings, task.opts, signal);
      if (!entries.length) throw empty();
      return { result: { entries } };
    }
  }
}

export interface AssistControl {
  runs: Record<string, AssistRun>;
  start: (key: string, task: AssistTask) => unknown;
  stop: (key: string) => unknown;
}

const IDLE: AssistRun = { busy: false, error: "" };

export const AssistContext = createContext<AssistControl>({ runs: {}, start: () => undefined, stop: () => undefined });

export function useAssist(key: string) {
  const c = useContext(AssistContext);
  return { run: c.runs[key] ?? IDLE, start: (task: AssistTask) => void c.start(key, task), stop: () => void c.stop(key) };
}
