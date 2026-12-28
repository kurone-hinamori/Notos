// Ollama の構造化出力(JSON Schema)定義

type Schema = Record<string, unknown>;

const str: Schema = { type: "string" };
const arr = (items: Schema): Schema => ({ type: "array", items });
const obj = (properties: Record<string, Schema>): Schema => ({
  type: "object",
  properties,
  required: Object.keys(properties),
});

const characterSheet = obj({
  name: str,
  reading: str,
  role: str,
  age: str,
  appearance: str,
  personality: str,
  speech: str,
  background: str,
  relations: str,
  bracket: { type: "string", enum: ["「」", "『』", "【】"] },
});

const entry = obj({ name: str, description: str });

export const conceptSchema = obj({
  title: str,
  tagline: str,
  genre: str,
  synopsis: str,
  characters: arr(obj({ name: str, role: str, summary: str })),
});

export const bibleSchema = obj({
  premise: str,
  worldview: str,
  style: str,
  timeline: str,
  characters: arr(characterSheet),
  places: arr(entry),
  items: arr(entry),
  terms: arr(entry),
});

export const outlineSchema = obj({
  chapters: arr(obj({ title: str, plan: str, beats: arr(str) })),
  // 使ってほしいセリフを、どの章のどの場面で使うか(番号は1始まり)
  lineScenes: arr(obj({ line: str, chapter: { type: "integer" }, scene: { type: "integer" } })),
  // この話の途中で手に入れる共通の品物を、どの章のどの場面で手に入れるか(番号は1始まり)
  acquireScenes: arr(obj({ name: str, chapter: { type: "integer" }, scene: { type: "integer" } })),
});

export const digestSchema = obj({ digest: str });

// 日本語を先に書かせ、英語はその訳にする(作者が日本語で読んで直せるように)
export const artCaptionSchema = obj({ captionJa: str, caption: str, characters: arr(str) });

export const artLooksSchema = obj({ captionJa: str, caption: str, human: { type: "boolean" } });

export const artTranslateSchema = obj({ text: str });

/** 本文から抽出した設定資料への追記 */
export const bibleUpdateSchema = obj({
  characters: arr(obj({ ...(characterSheet.properties as Record<string, Schema>), notes: str })),
  places: arr(obj({ name: str, description: str, notes: str })),
  items: arr(obj({ name: str, description: str, notes: str })),
  terms: arr(obj({ name: str, description: str, notes: str })),
});

/** 校閲で直す所(直す文と、直した後の文) */
export const proofreadSchema = obj({
  edits: arr(obj({ quote: str, replacement: str })),
});

export const issuesSchema = obj({
  issues: arr(obj({ quote: str, problem: str, replacement: str })),
});

/** 物語全体での決まり事に反する箇所。rule は決まり事の番号(1始まり)。理由を書いてから、本当に反するかを答えさせる */
export const ruleIssuesSchema = obj({
  issues: arr(obj({ quote: str, rule: { type: "integer" }, problem: str, violates: { type: "boolean" }, conflict: { type: "boolean" }, replacement: str })),
});

/** 短編集の共通の登場人物(と世界観)の案 */
export const castSchema = obj({
  world: str,
  characters: arr(characterSheet),
});

/** 1話の中で共通の登場人物に起きた変化 */
export const castChangesSchema = obj({
  changes: arr(obj({ name: str, change: str })),
});

/** 短編集の共通の設定(場所・品物・用語)の案 */
export const entriesSchema = obj({
  entries: arr(entry),
});

/** カクヨム連載:各回のサブタイトル */
export const subtitlesSchema = obj({ titles: arr(str) });

/** カクヨム連載:キャッチコピー・紹介文・タグ */
export const kakuyomuSchema = obj({ catchcopy: str, introduction: str, tags: arr(str) });

/** 番号を付けたセリフごとの話し手(speakers の中から選ぶ) */
export const bracketCheckSchema = (speakers: string[]): Schema =>
  obj({
    lines: arr(obj({ id: { type: "integer" }, speaker: { type: "string", enum: speakers } })),
  });

/** 本文の文が禁止事項の行為に当たるかの判定 */
export const forbiddenJudgeSchema = obj({
  results: arr(obj({ id: { type: "integer" }, violates: { type: "boolean" }, item: str, reason: str })),
});

// ---------------------------------------------------------------- 本文への指摘

const fixMode: Schema = { type: "string", enum: ["partial", "scene", "episode"] };
const noteFix = obj({ name: str, notes: str });

/** 指摘に合う直し方の提案。scene は書き直す場面の番号(1始まり。決められなければ0) */
export const fixSuggestSchema = obj({ mode: fixMode, scene: { type: "integer" }, reason: str });

/** 指摘にあわせた、あらすじ・構成・設定資料の見直し */
export const fixPlanSchema = obj({
  change: str,
  synopsis: str,
  plan: str,
  beats: arr(str),
  notes: arr(noteFix),
});

/** 選んだ範囲の書き直し */
export const fixPassageSchema = obj({ replacement: str });

/** 前の話の修正と食い違う箇所 */
export const impactSchema = obj({
  issues: arr(obj({ quote: str, problem: str, replacement: str })),
  rewrite: { type: "boolean" },
  reason: str,
});

/** 前の話の修正と、あらすじ・構成・設定資料の食い違い */
export const impactOutlineSchema = obj({
  conflict: { type: "boolean" },
  reason: str,
  synopsis: str,
  plan: str,
  beats: arr(str),
  notes: arr(noteFix),
});
