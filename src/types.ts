export interface CharacterOutline {
  name: string;
  role: string;
  summary: string;
}

/** ガチャで提示される物語の概要 */
export interface Concept {
  title: string;
  tagline: string;
  genre: string;
  synopsis: string;
  characters: CharacterOutline[];
}

export interface CharacterSheet {
  name: string;
  reading: string;
  role: string;
  age: string;
  appearance: string;
  personality: string;
  speech: string;
  background: string;
  relations: string;
  /** 本文の執筆中に判明した追加情報 */
  notes: string;
  /** セリフの括弧。念話で話す人ならざる存在は『』など。未設定は「」 */
  bracket?: SpeechBracket;
}

export type SpeechBracket = "「」" | "『』" | "【】";
export const SPEECH_BRACKETS: SpeechBracket[] = ["「」", "『』", "【】"];

/** 個人ではない話し手(視聴者のコメント、掲示板の書き込みなど)の括弧の決まり */
export interface SpeechRule {
  who: string;
  bracket: SpeechBracket;
}

/** 登場人物の読みのほかに、各話の初出に付けるルビ。ruby が空の語にはルビを付けない */
export interface RubyRule {
  word: string;
  ruby: string;
}

export interface Entry {
  name: string;
  description: string;
  /** 本文の執筆中に判明した追加情報 */
  notes: string;
}

/** 設定資料 */
export interface Bible {
  generated: boolean;
  premise: string;
  worldview: string;
  /** 文体指針(視点・時制・口調など) */
  style: string;
  timeline: string;
  characters: CharacterSheet[];
  places: Entry[];
  items: Entry[];
  terms: Entry[];
  /** 特殊なルビ */
  rubies?: RubyRule[];
}

export interface Issue {
  /** 本文中の該当箇所(原文のまま) */
  quote: string;
  problem: string;
  replacement: string;
  applied: boolean;
  /** 利用者による扱い。done: 対応済み、ignored: 無視(誤検出など) */
  state?: "done" | "ignored";
  /** 場面ごとに校閲した場合の、指摘のある場面(0始まり)。未設定は章全体の指摘 */
  scene?: number;
  /** 引用が本文と一致しない指摘:点検したときの本文の目印(本文が変わったら、無視の記録を引き継がない) */
  bodyKey?: string;
  /** 決まり事を点検できなかった記録。要確認のままなら点検が済んでいないので完成にせず、次の生成で点検だけをやり直す */
  unchecked?: true;
}

export interface Chapter {
  title: string;
  /** 章のあらすじ(構成) */
  plan: string;
  /** 場面ごとの展開 */
  beats: string[];
  body: string;
  /** 執筆済みの場面数 */
  sceneDone: number;
  /** 章の要約(以降の章の執筆時に前提として渡す) */
  digest: string;
  proofread: boolean;
  /** 場面ごとに校閲した場合の、場面ごとの校閲済みかどうか。未設定の場面は proofread に従う */
  sceneProofread?: boolean[];
  issues: Issue[];
  /** この章で使うセリフと、使う場面(0始まり) */
  lines?: { text: string; scene: number }[];
  /** この章の途中で手に入れる共通の品物と、手に入れる場面(0始まり) */
  acquire?: { name: string; scene: number }[];
  /** カクヨム連載:場面(=連載1回分)ごとのサブタイトル */
  sceneTitles?: string[];
  /** この章の本文で書かないこと(禁止事項)。1行に1つ、または読点で区切る */
  forbidden?: string;
  /** この章を書き直す前の本文など(1つ前だけ) */
  previous?: Pick<Chapter, "body" | "sceneDone" | "digest" | "proofread" | "sceneProofread" | "issues">;
  /** 場面(0始まり)を書き直す前の本文(1つ前だけ) */
  previousScenes?: Record<string, { text: string; digest: string; issues: Issue[] }>;
  /** 本文への指摘に沿って書き直している間だけ使う、作者の修正の指示(保存する本文には残さない) */
  revision?: string;
}

/** 本文への指摘の直し方。partial: 選んだ範囲だけ、scene: 場面(連載1回分)を書き直す、episode: 1話を書き直す */
export type FixMode = "partial" | "scene" | "episode";
export const FIX_MODES: FixMode[] = ["partial", "scene", "episode"];

/** 本文の一部の置き換え */
export interface FixEdit {
  /** 本文の該当箇所(本文のまま) */
  quote: string;
  replacement: string;
  /** 該当箇所のある場面(0始まり) */
  scene: number;
  problem?: string;
}

/** 設定資料の項目の「判明したこと」の書き換え */
export interface NoteFix {
  name: string;
  notes: string;
}

/** 指摘に沿った修正案(採用するまで本文には当てない) */
export interface FixDraft {
  mode: FixMode;
  /** 場面の書き直しの対象(0始まり) */
  scene?: number;
  /** 修正後の本文(話全体) */
  body: string;
  /** 部分修正:当てる置き換え */
  edits?: FixEdit[];
  /** 部分修正:当てられなかった置き換えと理由 */
  skipped?: { edit: FixEdit; reason: string }[];
  /** 修正にあわせて変える、あらすじ・構成・サブタイトル・設定資料(変えないものは未設定) */
  synopsis?: string;
  plan?: string;
  beats?: string[];
  sceneTitles?: string[];
  notes?: NoteFix[];
  /** 書き直した場面の校閲の結果 */
  issues?: Issue[];
  sceneProofread?: boolean[];
  /** 修正で変わる事実(以降の話の確認に使う) */
  change: string;
  createdAt: string;
  /** 修正案を作ったときの本文の目印(その後に本文が変わったかを知るため) */
  baseKey?: string;
}

/** 修正を採用する前の話の内容(元に戻すため) */
export interface EpisodeSnapshot {
  synopsis: string;
  chapter: Omit<Chapter, "previous" | "previousScenes" | "revision">;
  bible: Bible;
  /**
   * この話が残した、共通の登場人物・場所・品物・用語の経緯(採用した後に本文から作り直されるので、戻すときに使う)。
   * id は共通の設定の id(同じ名前の設定があっても取り違えないため)、name は表示と以前の控えのための名前。
   * 未設定は記録していない(以前のデータ)
   */
  history?: { id?: string; name: string; text: string }[];
}

/** 本文への指摘(連載の話) */
export interface Correction {
  id: string;
  createdAt: string;
  /** 指摘した範囲(本文のまま)。空なら話全体への指摘 */
  quote: string;
  /** 指摘した範囲のある場面、または書き直す場面(0始まり) */
  scene?: number;
  /** 指摘した範囲の、場面の中での位置(同じ文が何度か出てくる場合に使う) */
  offset?: number;
  /** 何が間違いか、どうあるべきか */
  note: string;
  /** モデルが提案した直し方 */
  suggested?: { mode: FixMode; scene?: number; reason: string };
  /** 利用者が選んだ直し方(未設定は提案に従う) */
  mode?: FixMode;
  draft?: FixDraft;
  /** open: 対応中、applied: 採用した、cancelled: 取り消した、reverted: 採用した後に元に戻した */
  state: "open" | "applied" | "cancelled" | "reverted";
  appliedAt?: string;
  /** 採用した修正で変わった事実(以降の話の確認に使う。利用者が直せる) */
  change?: string;
  /** 採用する前の内容 */
  before?: EpisodeSnapshot;
  /** 前の話の修正の影響を直すための指摘なら、その修正 */
  origin?: { episodeId: string; correctionId: string };
}

/** 前の話の修正の影響を確認した結果 */
export interface ImpactReport {
  source: { episodeId: string; correctionId: string; title: string; change: string };
  checkedAt: string;
  /** 本文で、修正後の事実と食い違う箇所。auto は「部分修正を当てる」で当てられるもの */
  items: (FixEdit & { problem: string; auto: boolean; note?: string })[];
  /** 話を書き直すことをすすめるか */
  rewrite: boolean;
  reason: string;
  /** あらすじ・構成・設定資料の更新案(食い違いがなければ未設定) */
  outline?: { synopsis?: string; plan?: string; beats?: string[]; notes?: NoteFix[]; reason: string };
  /** 確認できなかったところ(モデルの呼び出しに失敗した場面(0始まり)と、あらすじ・構成・設定資料の確認)。未設定はすべて確認できた */
  failed?: { scenes: number[]; outline: boolean };
  /** 利用者の選択 */
  decision?: "partial" | "rewrite" | "keep";
  outlineApplied?: boolean;
}

export type StoryStatus = "concept" | "producing" | "done";

export interface BookPlan {
  chapters: number;
  scenes: number;
  charsPerScene: number;
}

export interface Story {
  version: 1;
  id: string;
  /** "short" は短編集の1話(1章で完結する短編) */
  form?: "novel" | "short";
  createdAt: string;
  updatedAt: string;
  keywords: string[];
  /** ガチャを引いたときの補足の希望 */
  note?: string;
  title: string;
  tagline: string;
  genre: string;
  synopsis: string;
  characters: CharacterOutline[];
  status: StoryStatus;
  bible: Bible;
  chapters: Chapter[];
  plan: BookPlan;
  author: string;
  /** 使ってほしいセリフ(1件ずつ。本文のどこかで必ず使う) */
  lines?: string[];
  /** 短編集の話で、概要が未決定のうちに決めておくタイトル(おまかせ生成で使う) */
  plannedTitle?: string;
  /** 短編集の話で、出演させる共通の登場人物の id */
  castIds?: string[];
  /** 短編集の話を生成するとき、短編集側から渡される共有情報(生成の直前に設定される) */
  shared?: SharedContext;
  /** 表紙・挿絵など(長編のみ。短編集・連載は全体で持つ) */
  art?: ArtSet;
  /** 本に入れる Euros の画像(表紙・口絵・章扉・挿絵) */
  bookImages?: BookImages;
  /** 短編集・連載の話で、この話の本文で書かないこと(禁止事項)。1行に1つ、または読点で区切る */
  forbidden?: string;
  /** 連載の話の本文への指摘と、その修正の履歴 */
  corrections?: Correction[];
  /** 前の話の修正の影響を確認した結果(最後に確認したもの) */
  impact?: ImpactReport;
  /** 共通の設定の経緯をまとめたときの、もとの内容の目印(同じ内容から経緯をまとめ直さないため) */
  historyKey?: string;
  /** 構成や話を作り直す前の内容(1つ前だけ) */
  previous?: Pick<Story, "title" | "tagline" | "genre" | "synopsis" | "characters" | "bible" | "chapters" | "status" | "corrections" | "impact">;
}

/** 短編集の共通の登場人物。話をまたいで同一人物として扱う。 */
export interface SharedCharacter extends CharacterSheet {
  id: string;
  /** 話ごとの経緯(連作短編で、後の話に引き継ぐ) */
  history: { episodeId: string; text: string }[];
}

export type EntryKind = "places" | "items" | "terms";

/** 短編集の共通の設定(場所・品物・用語)。全話で同じものとして扱う。 */
export interface SharedEntry extends Entry {
  id: string;
  /** 話ごとの経緯(連作短編で、後の話に引き継ぐ) */
  history: { episodeId: string; text: string }[];
  /** 登場する最初の話。これより前の話には渡さない。未設定は最初の話から */
  fromEpisodeId?: string;
  /** 品物のみ:登場する最初の話での状態。start: 最初から持っている、during: その話の途中で手に入れる。未設定は start */
  acquire?: "start" | "during";
  /** 品物のみ:途中で手に入れる場合の場面。auto: 構成の作成時に決める、last: 最後の場面。未設定は auto */
  acquireAt?: "auto" | "last";
  /** 登場・入手の条件(任意) */
  condition?: string;
}

/** 各話に渡す共通の設定(場所・品物・用語)1件 */
export interface SharedEntryContext {
  kind: EntryKind;
  name: string;
  description: string;
  history: string;
  /** owned: 話の最初からある、acquire: この話の途中で手に入れる。未設定は owned */
  status?: "owned" | "acquire";
  /** acquire の場合、最後の場面で手に入れるかどうか */
  acquireAt?: "auto" | "last";
  condition?: string;
}

/** 短編集から各話へ渡す情報 */
export interface SharedContext {
  /** 出演する共通の登場人物(経緯はその話より前のものだけ) */
  characters: (CharacterSheet & { history: string })[];
  /** 共通の場所・品物・用語(経緯はその話より前のものだけ)。以前のデータには無いことがある */
  entries?: SharedEntryContext[];
  /** 共通の世界観 */
  world: string;
  /** 他の話で使われている名前(同名の別人を避ける) */
  avoidNames: string[];
  /** 連作短編の場合、これまでの話の流れ */
  previous: string;
  /** 個人ではない話し手の括弧の決まり */
  speechRules?: SpeechRule[];
  /** 物語全体での決まり事(1件ずつ)。なければ未設定 */
  rules?: string[];
  /** カクヨム連載の場合、この話の位置と1回分の長さ */
  serial?: {
    index: number;
    total: number;
    scenes: number;
    chars: number;
    /** 前の話の本文の末尾(この話の書き出しを自然につなげるため) */
    prevTail?: string;
  };
}

/** カクヨムに掲載するための情報 */
export interface KakuyomuInfo {
  /** キャッチコピー(35文字まで) */
  catchcopy: string;
  /** 紹介文 */
  introduction: string;
  /** タグ(8個まで) */
  tags: string[];
}

export const KAKUYOMU_CATCHCOPY_MAX = 35;
export const KAKUYOMU_TAGS_MAX = 8;
/** 必ず付けるタグ(カクヨムでは、AIで本文を作った作品に必須) */
export const KAKUYOMU_FIXED_TAGS = ["AI本文利用"];

/** 固定のタグを先頭に入れ、重複を除いたタグの並び */
export function withFixedTags(tags: string[]): string[] {
  return [...KAKUYOMU_FIXED_TAGS, ...tags.filter((t) => !KAKUYOMU_FIXED_TAGS.includes(t))];
}
/** 連載1回分の文字数の目安 */
export const KAKUYOMU_POST_MIN = 2000;
export const KAKUYOMU_POST_MAX = 2500;

export type AnthologyMode = "series" | "omnibus";

/** 短編集。各話は1章構成の独立した Story として持つ。 */
export interface Anthology {
  version: 1;
  kind: "anthology";
  id: string;
  createdAt: string;
  updatedAt: string;
  title: string;
  /** 全話に共通するキーワード(各話のガチャの初期値になる) */
  keywords: string[];
  note: string;
  author: string;
  /** 全話に共通するジャンル。空の場合は、話ごとにガチャで決まる */
  genre?: string;
  /** 新しく追加する話の規模の既定値 */
  plan: { scenes: number; charsPerScene: number };
  episodes: Story[];
  /** series: 連作短編(共通の人物・世界で話の順に時間が進む)、omnibus: 各話が独立。未設定は omnibus */
  mode?: AnthologyMode;
  /** 共通の世界観・舞台 */
  world?: string;
  /** 物語全体での決まり事(全話に共通する「〜すること」「〜しないこと」)。1行に1つ */
  rules?: string;
  /** 共通の登場人物 */
  cast?: SharedCharacter[];
  /** 共通の場所・品物・用語 */
  shared?: Partial<Record<EntryKind, SharedEntry[]>>;
  /** 個人ではない話し手(視聴者のコメントなど)の括弧の決まり */
  speechRules?: SpeechRule[];
  /** 全話に共通する特殊なルビ */
  rubies?: RubyRule[];
  /** まとめて生成で、概要が未決定の話のあらすじを自動で作る(おまかせ)。未設定は true */
  autoConcept?: boolean;
  /** まとめて生成で、「要確認」が残った話があれば次の話へ進まずに止まる。未設定は false */
  stopOnIssues?: boolean;
  /** kakuyomu: カクヨム連載(連作短編をもとに、話=章、場面=連載1回分として扱う)。未設定は短編集 */
  format?: "anthology" | "kakuyomu";
  /** カクヨム連載の掲載情報 */
  kakuyomu?: KakuyomuInfo;
  /** 表紙・挿絵など */
  art?: ArtSet;
  /** 本に入れる Euros の画像(表紙・口絵・章扉・挿絵) */
  bookImages?: BookImages;
}

/** 画像の種類。ART_KINDS(lib/art.ts)に足すと、画面に同じ形で並ぶ */
export type ArtKind = "sheet" | "cover" | "frontispiece" | "cast" | "map" | "chapter" | "illustration" | "promo" | "free";

/** 生成した画像の1枚。中身は別のファイルに保存する */
export interface ArtImage {
  file: string;
  seed: number;
  /** 生成に使った全文 */
  prompt: string;
  width: number;
  height: number;
  createdAt: string;
}

/** 絵の中に置く枠の1つ */
export interface ArtBox {
  id: string;
  /** character: 人物(キャラクターシートの人物を選べる)、object: 物、text: 文字 */
  kind: "character" | "object" | "text";
  /** 人物の枠:キャラクターシートの人物の名前。外見の説明を枠に入れる */
  name?: string;
  /** 文字の枠:題名・サブタイトル・著者名・自由な文字 */
  role?: "title" | "subtitle" | "author" | "free";
  /** 文字の枠:描く文字(改行できる) */
  text?: string;
  /** 枠の中の説明(日本語。ポーズや文字の見た目など) */
  captionJa: string;
  /** 英語(生成に使う) */
  caption: string;
  /** いまの英語の訳し元になった日本語 */
  captionFrom?: string;
  /** 位置。画像の上端・左端を0、下端・右端を1000にした [上, 左, 下, 右] */
  bbox: [number, number, number, number];
}

/** 画像の1項目(候補を何枚か作り、1枚を採用する) */
/** Euros の作品の画像(artworks/<artworkId>/artwork.json の images[].id) */
export interface EurosRef {
  artworkId: string;
  imageId: string;
}

/** 本に入れる Euros の画像。場所のキーは章(ch{番号})か話の id */
export interface BookImages {
  cover?: EurosRef;
  /** カラー口絵・登場人物紹介・地図(題名のページのあと) */
  front: EurosRef[];
  heads: Record<string, EurosRef>;
  /** scene の場面のあとに入れる(0始まり) */
  scenes: Record<string, { scene: number; ref: EurosRef }[]>;
}

export interface ArtItem {
  id: string;
  kind: ArtKind;
  title: string;
  /** 英語の説明。キャラクターシートでは、その人物の外見(他の画像にも使う) */
  prompt: string;
  /** 日本語の説明(作者が読んで直す。直すと英語に訳し直す) */
  promptJa?: string;
  /** いまの英語の訳し元になった日本語(promptJa と違えば、英語が古い) */
  promptFrom?: string;
  /** 英語を直接直した(日本語には反映されていない) */
  promptEdited?: boolean;
  /** キャラクターシート:対象の人物。ほかの画像:描く人物 */
  characters: string[];
  /** 場所。話の id または ch{章の番号} */
  place?: string;
  /** 挿絵:この場面の後に入れる(0始まり) */
  scene?: number;
  /** 自由な画像の大きさ */
  size?: [number, number];
  /** キャラクターシート:人ではない(ロボット・動物・物など) */
  notHuman?: boolean;
  /** キャラクターシートの画像を参照しない */
  noReference?: boolean;
  /** 表紙:保存と EPUB で題名と著者名を画像の上に重ねる。未設定は、文字の枠がなければ重ねる */
  coverText?: boolean;
  /** この画像だけで描いてほしくないもの(作者が書いたまま。日本語なら英語に訳して使う) */
  negative?: string;
  /** negative を英語にしたもの */
  negativeEn?: string;
  /** negativeEn を訳したときの negative */
  negativeFrom?: string;
  /** この画像で使う人物の外見(シートの外見から、描かないものに当たる部分を除いたもの) */
  looks?: ArtLook[];
  /** 人物・物・文字を置く枠(MOSS-Image の JSON レイアウト)。空なら説明文だけで描く */
  layout?: ArtBox[];
  images: ArtImage[];
  /** 採用した画像の file */
  chosen?: string;
}

export interface ArtLook {
  name: string;
  /** 元にしたシートの外見(英語) */
  from: string;
  /** 除いた描かないもの(英語) */
  negative: string;
  prompt: string;
}

export interface ArtSet {
  /** 全画像に共通する画風(英語) */
  style: string;
  /** 描いてほしくないもの(英語。未設定は既定) */
  negative?: string;
  items: ArtItem[];
}

export type Doc = Story | Anthology;

export function isAnthology(d: Doc | null | undefined): d is Anthology {
  return (d as Anthology | null)?.kind === "anthology";
}

export interface StorySummary {
  /** 以前のバージョンの一覧データでは欠けていることがある */
  kind?: "novel" | "anthology";
  /** 短編集の場合の形式(kakuyomu: カクヨム連載) */
  format?: "anthology" | "kakuyomu";
  /** 短編集の場合、完成した話の数 */
  doneCount: number;
  id: string;
  title: string;
  tagline: string;
  synopsis: string;
  keywords: string[];
  status: StoryStatus;
  createdAt: string;
  updatedAt: string;
  chapterCount: number;
  charCount: number;
}

export type ImageEngine = "moss" | "minimax_h3";

export interface ImageFiles {
  unet?: string;
  clip?: string;
  vae?: string;
}

/** Web 版の待ち受けに使うポートの既定 */
export const DEFAULT_WEB_PORT = 8720;

export interface Settings {
  ollamaUrl: string;
  /** 画像生成に使う ComfyUI の URL */
  comfyUrl: string;
  /** 画像生成のモデル(未設定は MOSS-Image) */
  imageEngine?: ImageEngine;
  /**
   * MOSS-Image で小さく描いた画像を、仕上がりの大きさにする方法。
   * model: 拡大用のモデルがあれば使う、refine: MOSS-Image で細部を描き直す、plain: そのまま拡大する。未設定は model
   */
  imageUpscale?: "model" | "refine" | "plain";
  /** モデルごとの ComfyUI のファイル(空なら自動で選ぶ) */
  imageFiles?: Partial<Record<ImageEngine, ImageFiles>>;
  model: string;
  temperature: number;
  numCtx: number;
  author: string;
  /** 本文の文字の大きさ(px) */
  bodyFontSize: number;
  /** 本文の数字の表記の統一(校閲のときに適用する) */
  numberStyle: "kanji" | "arabic" | "none";
  /** 外出先のブラウザーから使えるようにする */
  web?: boolean;
  webPort?: number;
  /** Web 版を使える Tailscale のアカウント(空なら、この PC の外からは使えない) */
  webUser?: string;
}

export const DEFAULT_SETTINGS: Settings = {
  ollamaUrl: "http://127.0.0.1:11434",
  comfyUrl: "http://127.0.0.1:8188",
  model: "",
  temperature: 0.8,
  numCtx: 16384,
  author: "",
  bodyFontSize: 15,
  numberStyle: "kanji",
};

export const DEFAULT_PLAN: BookPlan = { chapters: 12, scenes: 4, charsPerScene: 2000 };

export function emptyBible(): Bible {
  return {
    generated: false,
    premise: "",
    worldview: "",
    style: "",
    timeline: "",
    characters: [],
    places: [],
    items: [],
    terms: [],
  };
}
