import { invoke } from "@tauri-apps/api/core";
import { getJson, isWeb } from "./platform";
import type { Anthology, AnthologyMode, Concept, Doc, EntryKind, Settings, SharedCharacter, SharedEntry, Story, StorySummary } from "../types";
import { DEFAULT_PLAN, DEFAULT_SETTINGS, emptyBible, withFixedTags } from "../types";
import { newId } from "./text";
import type { EurosLibrary } from "./euros";

// ブラウザーで開いたときは、読むことだけをここで行う。書き込みはすべて PC の Notos に頼む(src/web/client.ts)
export const listStories = () => (isWeb ? getJson<StorySummary[]>("/api/stories") : invoke<StorySummary[]>("list_stories"));
export const loadStory = (id: string) => (isWeb ? getJson<Doc>(`/api/story/${id}`) : invoke<Doc>("load_story", { id }));
export const saveStory = (story: Doc) => invoke<void>("save_story", { story });
export const deleteStory = (id: string) => invoke<void>("delete_story", { id });

export const saveArt = (story: string, file: string, bytes: Uint8Array) => invoke<void>("save_art", bytes, { headers: { story, file } });
export async function loadArt(id: string, file: string): Promise<Uint8Array> {
  if (!isWeb) return new Uint8Array(await invoke<ArrayBuffer>("load_art", { id, file }));
  const res = await fetch(`/api/art/${id}/${file}`);
  if (!res.ok) throw new Error("画像を読み込めませんでした");
  return new Uint8Array(await res.arrayBuffer());
}
export const deleteArt = (id: string, file: string) => invoke<void>("delete_art", { id, file });

export function createStory(concept: Concept, keywords: string[], author: string, note = "", lines: string[] = []): Story {
  const now = new Date().toISOString();
  return {
    version: 1,
    id: newId(),
    createdAt: now,
    updatedAt: now,
    keywords,
    note,
    lines,
    title: concept.title,
    tagline: concept.tagline,
    genre: concept.genre,
    synopsis: concept.synopsis,
    characters: concept.characters,
    status: "concept",
    bible: emptyBible(),
    chapters: [],
    plan: { ...DEFAULT_PLAN },
    author,
  };
}

export const BLANK_CONCEPT: Concept = { title: "", tagline: "", genre: "", synopsis: "", characters: [] };

/** 短編集の1話分の空の枠を作る(概要はガチャで決める)。 */
export function createEpisode(a: Pick<Anthology, "keywords" | "note" | "author" | "plan">): Story {
  const s = createStory(BLANK_CONCEPT, [...a.keywords], a.author, a.note);
  s.form = "short";
  s.plan = { chapters: 1, scenes: a.plan.scenes, charsPerScene: a.plan.charsPerScene };
  return s;
}

/** 概要が決まっていない話かどうか */
export const isUndecided = (s: Story) => !s.title.trim() && !s.synopsis.trim();

export function createAnthology(opts: {
  title: string;
  keywords: string[];
  note: string;
  author: string;
  episodes: number;
  scenes: number;
  charsPerScene: number;
  mode: AnthologyMode;
  world: string;
  /** 物語全体での決まり事(1行に1つ) */
  rules?: string;
  cast: SharedCharacter[];
  shared: Partial<Record<EntryKind, SharedEntry[]>>;
  genre: string;
  /** kakuyomu: カクヨム連載として作る */
  format?: "anthology" | "kakuyomu";
}): Anthology {
  const now = new Date().toISOString();
  const base = { keywords: opts.keywords, note: opts.note, author: opts.author, plan: { scenes: opts.scenes, charsPerScene: opts.charsPerScene } };
  return {
    version: 1,
    kind: "anthology",
    id: newId(),
    createdAt: now,
    updatedAt: now,
    title: opts.title,
    genre: opts.genre,
    ...base,
    mode: opts.mode,
    world: opts.world,
    ...(opts.rules?.trim() ? { rules: opts.rules } : {}),
    cast: opts.cast,
    shared: opts.shared,
    autoConcept: true,
    stopOnIssues: false,
    format: opts.format ?? "anthology",
    ...(opts.format === "kakuyomu" ? { kakuyomu: { catchcopy: "", introduction: "", tags: withFixedTags([]) } } : {}),
    episodes: Array.from({ length: opts.episodes }, () => createEpisode(base)),
  };
}

const SETTINGS_KEY = "notos.settings";

export function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw) return { ...DEFAULT_SETTINGS, ...(JSON.parse(raw) as Partial<Settings>) };
  } catch {
    /* 既定値を使う */
  }
  return { ...DEFAULT_SETTINGS };
}

/**
 * アプリのデータフォルダーの settings.json から読む。まだなければ null。
 * (WebView の localStorage は、保存データが壊れて、後から書いた設定が起動のたびに消えることがあった)
 */
export async function loadSettingsFile(): Promise<Settings | null> {
  const saved = await invoke<Partial<Settings> | null>("load_settings");
  return saved ? { ...DEFAULT_SETTINGS, ...saved } : null;
}

export function persistSettings(s: Settings) {
  void invoke("save_settings", { settings: s }).catch(() => undefined);
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(s));
  } catch {
    /* 保存できなくても動作は継続する */
  }
}

/** Euros の作品の一覧(読むだけ。PC のときだけ) */
export const eurosLibrary = () => invoke<EurosLibrary>("euros_artworks");
/** Euros の作品の画像(PNG) */
export const eurosImage = async (artwork: string, file: string) => new Uint8Array(await invoke<ArrayBuffer>("euros_artwork_image", { artwork, file }));
