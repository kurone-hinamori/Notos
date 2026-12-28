import type { ChatMessage } from "./ollama";
import type { Bible, BookPlan, CharacterSheet, Correction, FixMode, SharedContext, SharedEntryContext, Story } from "../types";
import { bibleToText, dialogueLines, hasLine, lineQuoted, splitScenes, tail } from "./text";
import { explainForbidden, parseForbidden } from "./forbidden";
import { numberedRules, rulesBlock, rulesForFix } from "./rules";

const EDITOR = "あなたは「小説家になろう」「カクヨム」で人気作を数多く手がけてきた、ライトノベル作家兼編集者です。";

export const STYLE_GUIDE = `【文体・執筆ルール】
- 「小説家になろう」「カクヨム」に載っているような、テンポが良く読みやすいライトノベルの文体で書く。
- 会話文は「」で囲み、会話ごとに改行する。地の文には適度に心理描写・情景描写を入れる。
- 念話・心の声・人ならざる存在の声は『』、配信のコメント・掲示板の書き込み・システムメッセージなどは【】で表してよい。使ってほしいセリフで括弧が指定されている場合は、その括弧を使う。
- 一文を長くしすぎない。同じ語尾・同じ表現・同じ言い回しを連続させない。
- 視点と人称は設定資料の「文体指針」に従って一貫させる。途中で視点を混ぜない。
- 設定資料にある人物名・呼称・口調・外見・年齢・地名・品物の名称と設定を厳守する。既出の内容と矛盾させない。
- 新しい固有名詞・設定は必要最小限にとどめ、既出の設定と整合させる。
- 日本語として文法的に自然な文章にする。誤字脱字・助詞の誤り・主語の取り違えがないようにする。
- 段落は改行1つで区切る。段落の先頭に空白を入れない。
- 見出し、章題、箇条書き、記号による装飾、解説、前置き、あとがき、Markdownは一切出力しない。小説の本文のみを出力する。`;

const rand = () => Math.random().toString(36).slice(2, 8);

/** 短編集の1話として書く場合の目標文字数。長編なら undefined。 */
export type ShortSpec = { chars: number } | undefined;

const isShort = (s: Pick<Story, "form">) => s.form === "short";
const storyLength = (s: Story) => s.plan.chapters * s.plan.scenes * s.plan.charsPerScene;

/** ガチャ(企画案)の条件 */
export interface ConceptRequest {
  keywords: string[];
  note: string;
  /** 内容・タイトルが被らないようにする案のタイトル */
  avoidTitles: string[];
  /** 短編集の1話として考える場合 */
  short?: ShortSpec;
  /** 手入力したタイトル(指定するとこのタイトルで案を考える) */
  title?: string;
  /** 短編集から渡される共有情報(共通の登場人物・世界観・使用済みの名前・これまでの話) */
  shared?: SharedContext;
  /** 使ってほしいセリフ */
  lines?: string[];
  /** 禁止事項(この話・物語で書かないこと) */
  forbidden?: string[];
  /** ジャンル(短編集で全話共通のジャンルを決めている場合) */
  genre?: string;
}

const KIND_LABEL = { places: "場所", items: "品物", terms: "用語" } as const;

/** 使ってほしいセリフをプロンプト用の箇条書きにする */
const linesText = (lines: string[]) =>
  lines
    // 「話者「セリフ」」のように全体が囲んである場合は、外側の括弧を外して 話者「セリフ」 の形で渡す
    .map((l) => `- ${l.replace(/^[「『【](.*[「『【].*[」』】])[」』】]$/, "$1")}`)
    .join("\n");

export { parseForbidden } from "./forbidden";

/** その章(短編集・連載では話)の本文で書かないこと。話全体の禁止事項と、章の禁止事項を合わせる */
export function forbiddenOf(story: Story, ci: number): string[] {
  return parseForbidden([story.forbidden, story.chapters[ci]?.forbidden].filter(Boolean).join("\n"));
}

/** 物語全体での決まり事(連載・短編集で決めたもの) */
export const rulesOf = (story: Pick<Story, "shared">): string[] => story.shared?.rules ?? [];

/** 禁止事項の対象の呼び方(短編集・連載の話は「この話」、長編は「この章」) */
const forbiddenScope = (story: Story) => (isShort(story) ? "この話" : "この章");

/** 本文の執筆で、最後の方に置く禁止事項の指示 */
function forbiddenRules(story: Story, ci: number): string {
  const items = forbiddenOf(story, ci);
  if (!items.length) return "";
  const scope = forbiddenScope(story);
  return `
【${scope}で書かないこと(禁止事項・厳守)】
${explainForbidden(items)}
- ${scope}の本文では、上の禁じた行為・出来事を書かない。登場人物にさせない、起こさない。
- あらすじ・場面構成・直前の本文の流れに含まれていても書かない。その部分は別の行動や出来事に置き換えて、場面を成り立たせる。
- 後の${isShort(story) ? "話" : "章"}で起きることとして先取りせず、${scope}では始めない。
`;
}

/** 共通の登場人物をプロンプト用のテキストにする */
export function sharedCharactersText(chars: SharedContext["characters"]): string {
  return chars
    .map((c) => {
      const lines = [
        `■${c.name}${c.reading ? `(${c.reading})` : ""}`,
        c.role && `役割:${c.role}`,
        c.age && `年齢:${c.age}`,
        c.appearance && `外見:${c.appearance}`,
        c.personality && `性格:${c.personality}`,
        c.speech && `口調:${c.speech}`,
        c.background && `経歴:${c.background}`,
        c.relations && `関係:${c.relations}`,
        c.history && `これまでの経緯:${c.history}`,
      ];
      return lines.filter(Boolean).join("\n");
    })
    .join("\n");
}

/** この話の途中で手に入れる共通の品物 */
export function acquiringEntries(shared: SharedContext | undefined): SharedEntryContext[] {
  return (shared?.entries ?? []).filter((e) => e.status === "acquire");
}

/**
 * 場面ごとの「まだ手に入れていないもの/この場面で手に入れるもの」の指示。
 * あらすじに書くだけでは入手前に使ってしまうことがあるので、場面単位で明示する。
 */
function acquisitionNotes(story: Story, ci: number, si: number): string {
  const names = acquiringEntries(story.shared).map((e) => e.name);
  if (!names.length) return "";
  const notYet: string[] = [];
  const now: string[] = [];
  for (const name of names) {
    const at = story.chapters.flatMap((c, i) => (c.acquire ?? []).filter((x) => x.name === name).map((x) => ({ ci: i, si: x.scene })))[0];
    if (!at) continue;
    if (ci < at.ci || (ci === at.ci && si < at.si)) notYet.push(name);
    else if (ci === at.ci && si === at.si) now.push(name);
  }
  const parts: string[] = [];
  if (notYet.length) {
    parts.push(
      `【まだ手に入れていないもの】${notYet.join("、")}\n- この場面の時点では、登場人物はまだこれを持っていない。持っている・使う・身に着けている描写をしないこと。\n- 目的や噂、伝説として話題にするのはよい。`,
    );
  }
  if (now.length) {
    parts.push(
      `【この場面で手に入れるもの】${now.join("、")}\n- この場面で初めて手に入れる。場面の始まりではまだ持っておらず、この場面の出来事の結果として手に入れること。\n- 手に入れる瞬間を、省略せずに具体的に描くこと。\n- この場面の終わりには、登場人物がそれ自体を実際に手にしていること。手に入らない・別のものにすり替わる・失う、という結果にはしないこと。`,
    );
  }
  return parts.length ? `\n${parts.join("\n")}\n` : "";
}

/** 「」以外の括弧で話す人物の決まり(例:竜のセリフは『』) */
export function bracketRuleList(story: Story): { name: string; bracket: string }[] {
  return [
    ...story.bible.characters.filter((c) => c.bracket && c.bracket !== "「」").map((c) => ({ name: c.name, bracket: c.bracket! })),
    ...(story.shared?.speechRules ?? []).filter((r) => r.bracket !== "「」").map((r) => ({ name: r.who, bracket: r.bracket })),
  ];
}

/** 括弧の点検で、どの話し手にも当てはまらないセリフの答え */
export const OTHER_SPEAKER = "それ以外";

/** 括弧の点検で、人物ではなくても選べる話し手。選択肢にないと、決まりのある話し手と取り違えやすい */
const COMMON_SPEAKERS = ["その場にいる名前のない人物", "画面やシステムの表示"];

/** 括弧の点検で選べる話し手。決まりのない人物も入れておくと、その人のセリフを決まりのある話し手と取り違えにくい */
export function bracketSpeakers(story: Story): string[] {
  const rules = bracketRuleList(story).map((r) => r.name);
  const others = story.bible.characters.map((c) => c.name).filter((n) => !rules.includes(n));
  return [...new Set([...rules, ...others, ...COMMON_SPEAKERS, OTHER_SPEAKER])];
}

function bracketRules(story: Story): string {
  const rules = bracketRuleList(story);
  if (!rules.length) return "";
  return `\n【セリフの括弧の決まり】\n${rules.map((r) => `- ${r.name}:必ず${r.bracket}で書く(「」にしない)`).join("\n")}\n`;
}

/** 短編集の共有情報をプロンプトに差し込む指示にする */
function sharedInstructions(shared: SharedContext | undefined, target: "concept" | "bible"): string {
  if (!shared) return "";
  const parts: string[] = [];
  if (shared.world.trim()) parts.push(`【短編集の共通の世界観】\n${shared.world.trim()}\nこの世界観・舞台設定に従うこと。`);
  if (shared.previous.trim()) parts.push(`【これまでの話(連作短編)】\n${shared.previous.trim()}\nこれまでの話の後の出来事として、矛盾しないようにすること。ただし、あらすじや本文に「第1話」などの話数や、作品の外側の言葉を書かないこと。`);
  if (shared.characters.length) {
    parts.push(
      `【この話に登場する共通の登場人物(確定設定)】\n${sharedCharactersText(shared.characters)}\n` +
        (target === "concept"
          ? "これらの人物は、他の話にも登場する同一人物です。必ず登場させ、characters にも同じ name で含める。名前・性格・口調・関係・経緯を変えないこと。"
          : "これらの人物は確定済みの設定で、自動的に設定資料に追加されます。characters には含めないこと。他の人物との関係や経歴は、この設定と矛盾しないようにすること。"),
    );
  }
  const entryLine = (e: SharedEntryContext) =>
    `■${e.name}(${KIND_LABEL[e.kind]}):${e.description}${e.condition ? `(条件:${e.condition})` : ""}${e.history ? `(これまでの経緯:${e.history})` : ""}`;
  const owned = (shared.entries ?? []).filter((e) => e.status !== "acquire");
  const acquiring = acquiringEntries(shared);
  if (owned.length) {
    parts.push(
      `【短編集の共通の設定(場所・品物・用語)】\n${owned.map(entryLine).join("\n")}\n` +
        (target === "concept"
          ? "これらは他の話と共通の設定です。物語に必要なものだけを登場させる。登場させる場合は、名称・設定・経緯を変えないこと。同じ役割の別のものを新しく作らないこと。"
          : "これらは確定済みの設定で、自動的に設定資料に追加されます。places・items・terms には含めないこと。同じ役割の別のものを新しく作らないこと。"),
    );
  }
  if (acquiring.length) {
    parts.push(
      `【この話で初めて手に入れるもの】\n${acquiring.map(entryLine).join("\n")}\n` +
        `この話が始まる時点では、登場人物はまだこれを持っていない。この話の中で手に入れる${
          acquiring.some((e) => e.acquireAt === "last") ? "(「最後に手に入れる」と指定されたものは、物語の最後の場面で手に入れる)" : ""
        }。手に入れる前に、持っていたり使ったりしないこと(目的・噂・伝説として語るのはよい)。名称・設定は変えないこと。` +
        "この話の結末までに、登場人物がそれ自体を必ず実際に手に入れること。次の話からは持っているものとして扱うので、「手に入らなかった」「偽物だった」「別のものが本物だった」「手に入れたが失った」といった展開にはしないこと。" +
        (target === "bible" ? "これらも自動的に設定資料に追加されるので、items には含めないこと。" : ""),
    );
  }
  if (shared.avoidNames.length) {
    parts.push(`【使用済みの名前】${shared.avoidNames.join("、")}\nこれらは他の話の別人の名前なので、新しい人物には使わないこと。`);
  }
  return parts.join("\n\n");
}

export function conceptPrompt(req: ConceptRequest): ChatMessage[] {
  const { keywords, note, avoidTitles, short, title } = req;
  const serial = req.shared?.serial;
  const form = serial
    ? `Web連載のライトノベルの第${serial.index + 1}話(全${serial.total}話。約${short?.chars.toLocaleString()}字を${serial.scenes}回に分けて投稿する)`
    : short
      ? `1話で完結する短編ライトノベル(約${short.chars.toLocaleString()}字)`
      : "長編ライトノベル(文庫本1冊分)";
  const shared = sharedInstructions(req.shared, "concept");
  return [
    {
      role: "system",
      content: `${EDITOR}与えられたキーワードから、${form}の企画案を1つ考えます。出力はJSONのみ。`,
    },
    {
      role: "user",
      content: `次のキーワードをもとに、物語の概要を考えてください。

キーワード:${keywords.join("、") || "(なし)"}
${note.trim() ? `補足の希望:${note.trim()}\n` : ""}${title?.trim() ? `タイトル:「${title.trim()}」(このタイトルは確定。変更しないこと)\n` : ""}
${shared ? `${shared}\n` : ""}${
        req.lines?.length
          ? `\n【使ってほしいセリフ】\n${linesText(req.lines)}\nこれらのセリフは本文で必ずそのまま、上から順番に使います。上のセリフから順に、それぞれが自然に口にされる場面が生まれるような人物と展開にすること。\n`
          : ""
      }
【条件】
- すべてのキーワードを物語の核として自然に取り入れる。${req.forbidden?.length ? "ただし、下の禁止事項に当たるものは起こさない(禁止事項を優先する)。" : ""}
- 王道に収まらない、意外性のある切り口・設定にする(企画ID:${rand()})。
${
  title?.trim()
    ? `- title:必ず「${title.trim()}」とする。タイトルにふさわしい内容を考える。`
    : "- title:Web小説らしくキャッチーで、内容が伝わるタイトル(40字以内)。"
}
- tagline:読者の興味を引く一行キャッチコピー(40字以内)。
${
  req.genre?.trim()
    ? `- genre:必ず「${req.genre.trim()}」とする。このジャンルの物語として考える。`
    : "- genre:ジャンル(例:異世界ファンタジー、現代ラブコメ、ミステリー)。"
}
${
  serial
    ? `- これは連載の第${serial.index + 1}話です(全${serial.total}話)。約${short?.chars.toLocaleString()}字で、この話の中に1つの山場を作る。
- ${serial.index + 1 === serial.total ? "これは最終話です。これまでの伏線を回収し、物語全体を完結させる。" : serial.index === 0 ? "これは第1話です。主人公と世界の魅力、物語全体の目的や謎を提示し、続きが読みたくなる引きで終える。物語全体はまだ終わらせない。" : "前の話の続きとして始め、この話の出来事に区切りをつけつつ、次の話への引きを残して終える。物語全体はまだ終わらせない。"}
- synopsis:この話のあらすじ。250〜400字。話の終わり方まで含める。あらすじ中の`
    : short
      ? `- 約${short.chars.toLocaleString()}字で書き切れる規模にする。登場人物と舞台を絞り、1つの出来事・1つの感情の変化を鮮やかに描く。
- synopsis:あらすじ。250〜400字。起承転結と結末まで含め、この1話で物語が完結するようにする。あらすじ中の`
      : "- synopsis:あらすじ。400〜600字。起承転結と、結末の方向性まで含める。あらすじ中の"
}人物名は、必ず characters に挙げた name と一字一句同じ表記にする(別名・愛称を使わない)。
- characters:${short ? "登場人物を2〜4名。主人公と、物語の鍵となる人物を含める。" : "登場人物を4〜6名。主人公、ヒロインまたは相棒、敵対者・黒幕などを含める。"}name は日本語表記の氏名、role は役割、summary は人物像を60〜100字で。
${avoidTitles.length ? `- 次の案とは内容もタイトルも被らないこと:${avoidTitles.join(" / ")}` : ""}${
        req.forbidden?.length
          ? `

【${short ? "この話" : "この物語"}で書かないこと(禁止事項・厳守)】
${explainForbidden(req.forbidden)}
- 上の禁じた行為・出来事は、あらすじ・キャッチコピー・人物の説明のどこにも入れない。${short ? "この話" : "この物語"}の出来事として起こさず、登場人物にさせない。
- キーワードや補足の希望、これまでの話の流れから自然に思いつく展開でも、上に当たるものは避け、別の出来事で話を組み立てる。${serial && serial.index + 1 < serial.total ? "\n- 次の話以降で起きることとして予告・先取りもしない。" : ""}`
          : ""
      }${rulesBlock(req.shared?.rules, "あらすじ・登場人物の名前と設定を、決まり事に沿って考える。")}`,
    },
  ];
}

function conceptText(s: Pick<Story, "title" | "tagline" | "genre" | "synopsis" | "characters" | "keywords">): string {
  return `タイトル:${s.title}
キャッチコピー:${s.tagline}
ジャンル:${s.genre}
キーワード:${s.keywords.join("、")}
あらすじ:${s.synopsis}
登場人物:
${s.characters.map((c) => `- ${c.name}(${c.role}):${c.summary}`).join("\n")}`;
}

export function biblePrompt(s: Story): ChatMessage[] {
  const short = isShort(s);
  return [
    {
      role: "system",
      content: `${EDITOR}物語を書き始める前に、全編を通して参照する詳細な設定資料を作成します。出力はJSONのみ。`,
    },
    {
      role: "user",
      content: `次の企画から、設定資料を作成してください。${
        s.shared?.serial
          ? `これは連載小説の第${s.shared.serial.index + 1}話(約${storyLength(s).toLocaleString()}字)です。この話に必要な分だけを簡潔に、しかし具体的に書いてください。`
          : short
            ? `これは約${storyLength(s).toLocaleString()}字の1話完結の短編です。短編に必要な分だけを簡潔に、しかし具体的に書いてください。`
            : ""
      }

${conceptText(s)}
${s.shared ? `\n${sharedInstructions(s.shared, "bible")}\n` : ""}
【条件】
- premise:物語の前提・核となる謎や対立・結末の方向性を200〜300字で。
- worldview:世界観・舞台・時代・社会のルール(魔法や技術があればそのルール)を${short ? "150〜300字" : "300〜500字"}で。
- style:文体指針。視点(例:主人公の一人称/三人称一元視点)、時制、全体のトーン、会話と地の文の比率などを具体的に。
- timeline:物語の舞台設定上の時系列(物語開始時点までの重要な過去の出来事と、物語内の期間)。
- characters:企画の登場人物すべて(必要なら脇役も追加して${short ? "3〜6名" : "6〜10名"})。各人物について reading(読み仮名)、age、appearance(外見)、personality(性格)、speech(口調・一人称・二人称の呼び方の例)、background(経歴)、relations(他の人物との関係)を具体的に。bracket はセリフの括弧で、ふつうに声に出して話す人物は「」。念話・テレパシー・人ならざる存在の声など特別な話し方をする人物だけ『』、機械音声やシステムなどは【】にする。
- places:物語の主要な地名・場所を${short ? "1〜4件" : "4〜8件"}。description に位置関係や特徴を。
- items:物語上重要な品物・道具・能力を${short ? "0〜3件" : "2〜6件"}。
- terms:固有の用語・組織・種族などを必要なだけ(なければ空配列)。
- 設定同士が矛盾しないこと。名前の表記は統一すること。${
        parseForbidden(s.forbidden).length
          ? `
- ${short ? "この話" : "この物語"}では次のことを書かない(禁止事項・厳守):${parseForbidden(s.forbidden).join("、")}。禁じた行為を前提にした設定にしない(例:禁じた使い方を名物料理の作り方や人物の習慣にしない)。物そのものを設定から消す必要はない。
${explainForbidden(parseForbidden(s.forbidden))}`
          : ""
      }${rulesBlock(rulesOf(s), "設定資料のすべての項目を、決まり事に沿って作る。本文を書くときに決まり事を守るのに必要な設定(人物の名前など)は、ここで決めておく。")}`,
    },
  ];
}

export function outlinePrompt(s: Story, plan: BookPlan): ChatMessage[] {
  return [
    {
      role: "system",
      content: `${EDITOR}物語全体の章構成を設計します。出力はJSONのみ。`,
    },
    {
      role: "user",
      content: `${conceptText(s)}

【設定資料】
${bibleToText(s.bible)}

この物語の章構成を作ってください。${
        isShort(s)
          ? s.shared?.serial
            ? `これは連載小説の第${s.shared.serial.index + 1}話(全${s.shared.serial.total}話。約${storyLength(s).toLocaleString()}字)で、章は1つだけです。各場面はそれぞれ連載の1回分(約${s.plan.charsPerScene.toLocaleString()}字)として投稿するので、場面ごとに見せ場を作り、場面の終わりは次の回が読みたくなる引きにしてください。${
                s.shared.serial.index + 1 === s.shared.serial.total
                  ? "これは最終話なので、最後の場面で物語全体を完結させてください。"
                  : "最後の場面はこの話の区切りとし、次の話への引きを残してください(物語全体はまだ終わらせない)。"
              }`
            : `これは約${storyLength(s).toLocaleString()}字の1話完結の短編なので、章は1つだけです。beats で導入・展開・山場・結末を組み立て、最後の場面で物語を完結させてください。`
          : ""
      }

【条件】
- 全${plan.chapters}章。chapters 配列の要素数を必ず${plan.chapters}にする。
- 各章は title(章題)、plan(その章のあらすじ。150〜250字)、beats(場面ごとの展開。要素数は必ず${plan.scenes}。各60〜120字で、具体的な出来事・会話の要点・感情の動きを書く)。
- 起承転結を意識し、前半で世界と人物を魅力的に提示し、中盤で状況を転換させ、終盤で伏線を回収して、最終章で物語を完結させる。
- 設定資料の人物・地名・品物を活用し、各章の出来事が前後の章と因果でつながるようにする。矛盾や唐突な展開を避ける。
- 最終章の最後の場面で、あらすじの結末にふさわしい形で物語を締めくくる。${
        parseForbidden(s.forbidden).length
          ? `
- ${isShort(s) ? "この話" : "この物語"}では次のことを書かない(禁止事項・厳守):${parseForbidden(s.forbidden).join("、")}。plan にも beats にも禁じた行為・出来事を入れず、別の出来事で話を組み立てる。
${explainForbidden(parseForbidden(s.forbidden))}`
          : ""
      }${
        s.lines?.length
          ? `

【使ってほしいセリフ】
${linesText(s.lines)}
- これらのセリフは本文で必ず一字一句そのまま、上から順番に使う。上のセリフほど前の場面、下のセリフほど後の場面になるようにし、順番を入れ替えないこと(同じ場面で続けて使う場合も、上から順に)。
- それぞれのセリフが自然に、効果的に口にされる場面を決め、その場面の beats に、誰がどんな状況でそのセリフを言うのかを書き込むこと。
- lineScenes に、すべてのセリフについて、line(上のセリフをそのまま)、chapter(章の番号。1始まり)、scene(その章の中の場面の番号。1始まり)を入れること。`
          : "\n- lineScenes は空配列にする。"
      }${
        acquiringEntries(s.shared).length
          ? `

【この話で初めて手に入れるもの】
${acquiringEntries(s.shared)
  .map((e) => `- ${e.name}${e.acquireAt === "last" ? "(必ず最後の場面で手に入れる)" : ""}${e.condition ? `(条件:${e.condition})` : ""}`)
  .join("\n")}
- 物語の始まりでは、登場人物はまだこれを持っていない。どの場面で手に入れるかを決め、その場面の beats に、どうやって手に入れるのかを書き込むこと。
- その場面で、登場人物がそれ自体を必ず実際に手に入れること(次の話からは持っているものとして扱う)。「手に入らなかった」「偽物だった」「別のものが本物だった」「手に入れたが失った」という展開にはしないこと。
- それより前の場面の beats では、持っている・使う展開にしないこと(探す、目指す、話題にするのはよい)。
- acquireScenes に、上のそれぞれについて、name(上の名称をそのまま)、chapter(章の番号。1始まり)、scene(その章の中の場面の番号。1始まり)を入れること。`
          : "\n- acquireScenes は空配列にする。"
      }${rulesBlock(rulesOf(s), "plan と beats も、決まり事に沿って書く。本文で守るのに必要なこと(人物の名前など)は、beats の中で具体的に決めておく。")}`,
    },
  ];
}

export function scenePrompt(opts: {
  story: Story;
  ci: number;
  si: number;
  target: number;
  previousTail: string;
  existingInScene?: string;
  /** この場面で必ず使うセリフ(まだ本文に入っていないもの) */
  lines?: string[];
  /** 後の場面で使うので、この場面ではまだ使わないセリフ */
  later?: string[];
  /** 場面を書き直す場合の、この場面の後に続く本文の冒頭 */
  nextHead?: string;
}): ChatMessage[] {
  const { story, ci, si, target, previousTail, existingInScene } = opts;
  const ch = story.chapters[ci];
  const prev = story.chapters
    .slice(0, ci)
    .map((c, i) => `第${i + 1}章「${c.title}」:${c.digest || c.plan}`)
    .join("\n");
  const next = story.chapters[ci + 1];
  const lastScene = ci === story.chapters.length - 1 && si === ch.beats.length - 1;
  const outline = story.chapters.map((c, i) => `第${i + 1}章「${c.title}」:${c.plan}`).join("\n");

  const serial = story.shared?.serial;
  const system = `${EDITOR}設定資料と構成に忠実に、${serial ? "Web連載小説" : isShort(story) ? "1話完結の短編小説" : "長編小説"}の本文を一場面ずつ執筆します。

【設定資料】
${bibleToText(story.bible)}

【全体の構成】
${outline}

${STYLE_GUIDE}`;

  const user = `物語「${story.title}」を執筆しています。

${prev ? `【これまでの展開】\n${prev}\n` : ""}
【現在の章】第${ci + 1}章「${ch.title}」
章のあらすじ:${ch.plan}
この章の場面構成:
${ch.beats.map((b, i) => `${i + 1}. ${b}${i === si ? "  ←今回執筆する場面" : ""}`).join("\n")}

${
  previousTail
    ? `【直前の本文(この続きから書く)】\n${previousTail}\n`
    : serial && serial.index > 0
      ? `【前の話までのあらすじ】\n${story.shared?.previous || "(なし)"}\n${serial.prevTail ? `\n【前の話の最後の本文】\n${serial.prevTail}\n` : ""}\nこれは連載の第${serial.index + 1}話の書き出しです。前の話の続きとして、自然につなげて書き始めてください。\n`
      : "【これが物語の冒頭です】\n"
}
${opts.nextHead ? `【この場面の後に続く本文の冒頭(すでに書かれている)】\n${opts.nextHead}\n\nこの場面は書き直しです。上の本文へ自然につながるように書き、上の本文の内容を先に書かないでください。\n` : ""}${existingInScene ? `【この場面でここまでに書いた部分】\n${tail(existingInScene, 1500)}\n\n上の続きを、同じ場面のまま書き足してください。場面を終わらせたり、まとめに入ったりしないでください。\n` : ""}
【今回の指示】
場面${si + 1}「${ch.beats[si]}」を、約${target}字で執筆してください。
- 直前の本文から自然につなげる。同じ内容を繰り返さない。
- この場面の範囲だけを書く。次の場面以降の出来事を先取りしない。
${
  serial
    ? `- この場面は、連載の1回分として単独で投稿される。読者を引きつける見せ場を入れ、${
        lastScene
          ? serial.index + 1 === serial.total
            ? "これが連載の最終回です。全ての伏線を回収し、余韻のある結末で物語全体を締めくくる。"
            : "これはこの話の最後の回です。この話の出来事に区切りをつけ、次の話が気になる引きで終える。物語全体はまだ終わらせない。"
          : "最後は次の回が読みたくなる引きで終える。物語を勝手に終わらせない。"
      }`
    : lastScene
      ? "- これが物語の最終場面です。全ての伏線を回収し、余韻のある結末で物語を締めくくる。"
      : `- 物語を勝手に終わらせない。この場面は${next && si === ch.beats.length - 1 ? `次の章(${next.title})` : "次の場面"}へ続く途中経過である。`
}
- 描写・心理・会話を丁寧に書き込み、あっさり要約せず、場面として具体的に描く。
${acquisitionNotes(story, ci, si)}${bracketRules(story)}${
  opts.lines?.length
    ? `
【この場面で必ず使うセリフ】
${linesText(opts.lines)}
- 上のセリフを、この場面の会話として必ず使うこと。括弧の中の言葉は一字一句変えない(言い換え・省略・語尾の変更をしない)。
- 括弧の種類(「」『』【】)も指定どおりにする。『』や【】で指定されたものを「」に変えない。
- 複数ある場合は、上から順番に登場させること。
- 話者が書かれている場合はその人物に言わせる。セリフが自然に出てくるように、直前の会話や状況を組み立てること。
`
    : ""
}${
  opts.later?.length
    ? `
【この場面ではまだ使わないセリフ】
${linesText(opts.later)}
- これらは後の場面で使うので、この場面では誰にも言わせないこと(同じ意味の言い回しも避ける)。
`
    : ""
}${rulesBlock(rulesOf(story), "この場面の本文で、当てはまる決まり事をすべて守る。場面構成や直前の本文が決まり事に沿っていなくても、この場面では守る。")}${revisionRules(story, ci)}${forbiddenRules(story, ci)}本文のみを出力してください。${
  forbiddenOf(story, ci).length ? `禁止事項(${forbiddenOf(story, ci).join("、")})に当たる行為・出来事は書かないこと。` : ""
}`;

  return [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
}

export function digestPrompt(story: Story, ci: number): ChatMessage[] {
  const ch = story.chapters[ci];
  return [
    { role: "system", content: `${EDITOR}小説の章を正確に要約します。出力はJSONのみ。` },
    {
      role: "user",
      content: `次は第${ci + 1}章「${ch.title}」の本文です。後の章を執筆するときの前提資料にするため、この章で起きた出来事、判明した事実、登場人物の状態・関係の変化、未回収の伏線を、300字以内で簡潔に要約してください。

${ch.body}`,
    },
  ];
}

export function bibleUpdatePrompt(story: Story, ci: number): ChatMessage[] {
  const ch = story.chapters[ci];
  const known = [
    ...story.bible.characters.map((c) => c.name),
    ...story.bible.places.map((c) => c.name),
    ...story.bible.items.map((c) => c.name),
    ...story.bible.terms.map((c) => c.name),
  ];
  return [
    { role: "system", content: `${EDITOR}本文と設定資料の整合性を管理する担当者として、本文から設定資料への追記事項を抽出します。出力はJSONのみ。` },
    {
      role: "user",
      content: `【現在の設定資料】
${bibleToText(story.bible)}

【第${ci + 1}章「${ch.title}」本文】
${ch.body}

本文を読み、設定資料に追記すべき事項を抽出してください。
- 本文で新しく登場した人物・地名・品物・用語は、新規項目として全フィールドを埋めて追加する。
- 既存の項目(${known.join("、")})については、本文で新たに判明した事実・状態の変化(負傷、所持品、関係の変化、新たな呼称など)だけを notes に書く。設定資料に既にある内容は書かない。
- 本文に書かれていないことを創作しない。追記がなければ空配列にする。
- 既存項目に追記する場合は name を既存と完全に同じ表記にし、他のフィールドは空文字にする。`,
    },
  ];
}

const ART_SAFE_RULE = "性的な描写・裸・下着・過度な流血は書かず、一般向けの書籍に載せられる内容にする。";

/** キャラクターシートに使う、人物の外見の英語の説明 */
export function artLooksPrompt(opts: { title: string; genre: string; world: string; character: CharacterSheet }): ChatMessage[] {
  const c = opts.character;
  return [
    { role: "system", content: "あなたは小説の挿絵のキャラクターデザイナーです。画像生成モデルに渡す、人物の外見の英語の説明を書きます。" },
    {
      role: "user",
      content: `次の人物の外見を、キャラクターシートに使う英語の説明にしてください。

【作品】${opts.title}(${opts.genre})
【世界観】${opts.world.slice(0, 600)}
【人物】${c.name}
役割:${c.role}
年齢:${c.age}
外見:${c.appearance}
性格:${c.personality}

【守ること】
- caption に、完成した絵の描写として英語の1段落(30〜70語)で書く。年齢に合った見た目、体格、髪型と髪の色、目の色、表情の傾向、服装と持ち物を具体的に書く。
- 人間(人の姿をした種族も含む)なら human を true にする。ロボット・ドローン・動物・魔物・物など人の姿ではないなら human を false にし、形、大きさ、色、材質、目や表情の出し方などの特徴を書く。人が持っている・連れているとは書かない。
- 外見の記述がない部分は、作品の雰囲気に合わせて決める。同じ人物をほかの絵でも描くので、はっきり見分けられる特徴を入れる。
- 人物そのものだけを書き、場所・背景・その場の動きは書かない。
- 日本語の名前は書かない。${ART_SAFE_RULE}
- captionJa に、同じ内容を作者が読むための自然な日本語で先に書き、caption はその英訳にする(内容をそろえる)。
`,
    },
  ];
}

/** 作者が直した日本語の説明を英語にする/英語の説明を日本語にする */
export function artTranslatePrompt(opts: {
  text: string;
  to: "en" | "ja";
  sheet: boolean;
  characters: CharacterSheet[];
  /** 直す前の日本語と、その英語(変わっていない部分の英語を変えないため) */
  previous?: { ja: string; en: string };
  /** 絵の中の枠の説明を訳すとき、その枠(文字の枠なら描く文字、人物の枠なら誰か) */
  box?: { kind: "character" | "object" | "text"; name?: string; text?: string };
}): ChatMessage[] {
  // 外見を見せると訳に書き足してしまうので、呼び方を決めるための役割と年齢だけにする
  // 文字の枠では、描く文字の中の名前を人物と取り違えて書き足すので、人物を見せない
  const textBox = opts.box?.kind === "text";
  const cast = textBox ? "" : opts.characters.map((c) => `- ${c.name}:${c.role} ${c.age}`.slice(0, 80)).join("\n");
  if (opts.to === "ja")
    return [
      { role: "system", content: "あなたは翻訳者です。画像生成に使う英語の絵の説明を、作者が読むための日本語にします。" },
      {
        role: "user",
        content: `次の英語の絵の説明を、自然な日本語に訳してください。

【英語】
${opts.text}

【守ること】
- text に日本語で書く。内容を足したり省いたりしない。`,
      },
    ];
  const lines = (opts.box?.text ?? "").split("\n").map((s) => s.trim()).filter(Boolean);
  const about = !opts.box
    ? ""
    : textBox
      ? `\n【この説明について】\n絵の中に文字を描く枠の、文字の見た目の指定です。この枠に描く文字は次のとおりです。\n${lines.map((s) => `「${s}」`).join("\n") || "(まだない)"}\n説明の中にこの文字(またはその一部)が出てきたら、それは人物や会社ではなく「描く文字」のことです。英語では the text "あんころもち" のように、日本語のまま引用符で囲んで書きます。`
      : opts.box.name
        ? `\n【この説明について】\n絵の中で「${opts.box.name}」を描く枠の、ポーズや動作の指定です。主語が書いていなければ、この人物のことです。`
        : `\n【この説明について】\n絵の中の一つの枠に描くものの指定です。`;
  return [
    { role: "system", content: "あなたは翻訳者です。作者が日本語で書いた絵の説明を、画像生成モデルに渡す英語にします。" },
    {
      role: "user",
      content: `次の日本語の絵の説明を英語に訳してください。

【日本語】
${opts.text}${opts.previous ? `\n【直す前の日本語】\n${opts.previous.ja}\n【直す前の英語】\n${opts.previous.en}` : ""}${about}
${textBox ? "" : `【人物】\n${cast || "(なし)"}\n`}
【守ること】
- text に英語の1段落で書く。日本語に書いてあることはすべて訳し、勝手に足したり省いたりしない。色・数・位置などの細かい指定もそのまま訳す。訳は日本語と同じくらいの長さにする。
- 「」で囲んだ文字は絵に描く文字なので訳さず、日本語のまま "…" で囲んで書く。改行はそのまま、記号は「¥」(円記号)などの見たとおりの文字で書く。${opts.previous ? "\n- 作者が直したのは【直す前の日本語】との違いの部分だけ。変わっていない部分は【直す前の英語】の言い回しをそのまま使い、違う部分だけを訳して直す。消された部分は英語からも消す。" : ""}${
        textBox
          ? ""
          : `\n- 人物の名前は英語に書かない。${opts.sheet ? '"the woman"、"he"、人ではないなら "it" のように呼ぶ。' : '【人物】を参考に "the young woman"、"the older man" のように短く呼ぶ。日本語に書いていない髪・目・服装・持ち物は書き足さない(人物の外見は別に足す)。'}\n- 【人物】は呼び方を決めるためだけのもの。年齢・役割・関係は訳に書かない。日本語に出てこない人物を訳に足さない。`
      }
- ${ART_SAFE_RULE}`,
    },
  ];
}

/** 画像ごとのネガティブプロンプト(描いてほしくないもの)を英語の語句にする */
export function artNegativePrompt(text: string): ChatMessage[] {
  return [
    { role: "system", content: "あなたは翻訳者です。画像生成のネガティブプロンプトを英語にします。" },
    {
      role: "user",
      content: `作者が「この画像に描いてほしくないもの」を書きました。画像生成モデルのネガティブプロンプトに使う、英語の短い語句のカンマ区切りにしてください。

【日本語】
${text}

【守ること】
- text に書く。例:「バット、長袖」→ "baseball bat, bat, long sleeves"
- 「〜を持っていない」「〜は描かない」のような否定の文は、描いてほしくない物の名前だけにする(例:「バットは持っていない」→ "baseball bat, holding a bat")。
- 書いてあるものだけを訳し、別のものを足さない。英語で書いてある語句はそのまま使う。`,
    },
  ];
}

/** 人物の外見から、この画像で描かないものに当たる部分だけを除く */
export function artLookTrimPrompt(look: string, negative: string): ChatMessage[] {
  return [
    { role: "system", content: "あなたは画像生成のプロンプトを整える編集者です。" },
    {
      role: "user",
      content: `次は人物の外見の英語の説明です。この画像では【描かないもの】を描きません。説明から、描かないものに当たる部分だけを消してください。

【外見】
${look}

【描かないもの】
${negative}

【守ること】
- text に、消したあとの外見を書く。
- 描かないもの(と、それを持つ・使うといった、それに関わる言い回し)だけを消す。文の一部だけが当たるなら、その部分だけを消して文を整える。
- それ以外は一語も変えない。言い換えたり、足したりしない。
- 当たる部分がなければ、外見をそのまま書く。`,
    },
  ];
}

/** 画像の説明文(人物の外見は別に足すので、ここでは書かせない) */
export function artCaptionPrompt(opts: {
  kind: string;
  title: string;
  genre: string;
  world: string;
  synopsis: string;
  scene: string;
  request: string;
  characters: CharacterSheet[];
}): ChatMessage[] {
  const cast = opts.characters.map((c) => `- ${c.name}:${c.role} ${c.appearance}`.slice(0, 200)).join("\n");
  return [
    { role: "system", content: "あなたは小説の挿絵のアートディレクターです。画像生成モデルに渡す、完成した絵の英語の説明を書きます。" },
    {
      role: "user",
      content: `次の小説の「${opts.kind}」の絵の説明を書いてください。

【作品】${opts.title}(${opts.genre})
【世界観】${opts.world.slice(0, 600)}
【あらすじ】${opts.synopsis.slice(0, 800)}${opts.request ? `\n【作者の希望】${opts.request}` : ""}${opts.scene ? `\n【描く場面の本文】\n${opts.scene.slice(0, 3000)}` : ""}
【人物】
${cast || "(なし)"}

【守ること】
- caption に、依頼文ではなく完成した絵の描写として、英語の1段落(40〜90語)で書く。構図、場所、光、雰囲気、人物の動きと表情を具体的に書く。
- 人物の髪・目・服装は別に足すので書かない。人物は名前ではなく "the young woman" のように呼ぶ。
- 絵の中に文字や看板を描かせない。${ART_SAFE_RULE}
- captionJa に、同じ内容を作者が読むための自然な日本語で先に書き、caption はその英訳にする(内容をそろえる)。captionJa では人物を名前で呼んでよい。
- characters に、絵に描く人物の名前を【人物】の表記のまま入れる(多くても3人。人物を描かない絵なら空の配列)。`,
    },
  ];
}

/** 校閲。本文を書き直させず、直す所だけを挙げさせる */
export function proofreadChunkPrompt(bible: Bible, chunk: string, keepLines: string[] = [], forbidden: string[] = []): ChatMessage[] {
  const names = [
    ...bible.characters.map((c) => `${c.name}${c.reading ? `(${c.reading})` : ""}`),
    ...bible.places.map((c) => c.name),
    ...bible.items.map((c) => c.name),
    ...bible.terms.map((c) => c.name),
  ];
  return [
    {
      role: "system",
      content: `あなたは出版社の経験豊富な校閲者です。小説の本文を校閲し、直す所だけを挙げます。出力はJSONのみ。`,
    },
    {
      role: "user",
      content: `次の本文を最初から最後まで一文ずつ校閲し、直す所をすべて edits に挙げてください。

【修正すること】
- 誤字・脱字・変換ミス、助詞の誤用、文法的におかしい表現、主語と述語のねじれ。
- 同一語句の不自然な繰り返し、表記ゆれ、句読点・かぎ括弧の不備。
- 固有名詞が次の表記から外れている場合は正しい表記に直す:${names.join("、")}
  (名字だけ・名前だけの呼び方や愛称は、誤りではないので直さない)

【守ること】
- 内容・展開・文体・口調・段落(改行)は変えない。文章を書き足したり削ったりしない。
- 問題がない箇所は一字も変えない。
- ｜と《》はルビや傍点の記法なので、消したり書き換えたりしない。${
        keepLines.length ? `\n- 次のセリフは作者が指定したものなので、一字も変えない:${keepLines.join("")}(括弧の種類も変えない)` : ""
      }${
        forbidden.length
          ? `
- 次は作者が決めた禁止事項(書かない行為・出来事)。修正で、禁じた行為を新たに書き込まない。禁じた行為に当たらない形で触れている箇所は、消したり言い換えたりしない。
${explainForbidden(forbidden)}`
          : ""
      }

【答え方】
- quote:直す所を含む一文を、本文から一字一句そのまま抜き出す(改行をまたがない)。
- replacement:quote を直した後の文。直す所以外は変えない。
- 本文に出てくる順に挙げる。1つの文に直す所がいくつかあれば、まとめて1件にする。
- 直す所のない文は挙げない。直す所が1つもなければ、edits を空にする。

【本文】
${chunk}`,
    },
  ];
}

/** 章の中の1場面だけを点検する場合の、その場面より前の本文と、手に入れる品物の注意 */
function sceneScope(story: Story, ci: number, si: number) {
  const ch = story.chapters[ci];
  const scenes = splitScenes(ch.body);
  const label = isShort(story) ? `場面${si + 1}` : `第${ci + 1}章「${ch.title}」の場面${si + 1}`;
  const before = scenes.slice(0, si).join("\n\n");
  const acquire = (ch.acquire ?? []).map((x) =>
    x.scene > si
      ? `- 「${x.name}」は、後の場面で初めて手に入れる。この場面で、登場人物が「${x.name}」を持っている・使っている描写がないか(話題にするだけならよい)。`
      : x.scene === si
        ? `- 「${x.name}」は、この場面で初めて手に入れる。この場面より前から持っているような描写がないか。また、この場面で実際に「${x.name}」そのものを手に入れているか(手に入れていない、別のものにすり替わっている場合は問題として挙げる)。`
        : "",
  );
  return { label, text: scenes[si] ?? "", before, acquire: acquire.filter(Boolean) };
}

export function consistencyPrompt(story: Story, ci: number, si?: number): ChatMessage[] {
  if (si !== undefined) return sceneConsistencyPrompt(story, ci, si);
  const ch = story.chapters[ci];
  const prev = story.chapters
    .slice(0, ci)
    .map((c, i) => `第${i + 1}章:${c.digest || c.plan}`)
    .join("\n");
  return [
    { role: "system", content: `あなたは小説の校閲者です。本文と設定資料の矛盾を点検します。出力はJSONのみ。` },
    {
      role: "user",
      content: `【設定資料】
${bibleToText(story.bible)}
${revisionRules(story, ci)}
${prev ? `【これまでの章の要約】\n${prev}\n` : ""}
【点検する本文:第${ci + 1}章「${ch.title}」】
${ch.body}

本文に、次のような問題がないか点検してください。
- 設定資料と食い違う人物の名前・呼称・年齢・外見・口調・能力・所持品・地名。
- 前の章までの展開、同じ章内の出来事との時系列・事実の矛盾(死んだはずの人物が登場する、場所や時間の食い違いなど)。
- 人物の呼び方や一人称の突然のブレ。${forbiddenCheck(story, ci)}${ch.acquire?.length ? `\n${ch.acquire
        .map(
          (x) =>
            `- 「${x.name}」は、この章の${x.scene + 1}番目の場面(場面は空行で区切られている)で初めて手に入れる。それより前に、登場人物が「${x.name}」を持っている・使っている描写がないか(話題にするだけならよい)。また、その場面で実際に「${x.name}」そのものを手に入れているか(手に入れていない、別のものにすり替わっている場合は問題として挙げる)。`,
        )
        .join("\n")}` : ""}

${bracketRules(story)}
見つかった問題だけを issues に列挙してください(最大10件)。
- quote:本文中の該当箇所を、一字一句そのまま、10〜40字程度で抜き出す(本文中に1回しか現れない部分にする)。
- problem:何が問題かを簡潔に。
- replacement:quote を置き換える修正案(quote と同じ範囲を直した文字列)。置き換えで直せない場合は空文字にする。
問題がなければ issues は空配列にしてください。`,
    },
  ];
}

/** 校閲で、禁止事項に当たる行為が書かれていないかも点検する */
function forbiddenCheck(story: Story, ci: number): string {
  const items = forbiddenOf(story, ci);
  if (!items.length) return "";
  const scope = forbiddenScope(story);
  return `
- ${scope}で書かないことになっている行為・出来事(下の禁止事項)が書かれていないか。禁じた行為が書かれていれば問題として挙げ、replacement はその行為を取り除くか、禁止事項に当たらない別の行為に置き換えた文にする(置き換えで直せない場合は空文字にする)。物の名前が出てくるだけの箇所は問題にしない。

【禁止事項(作者が決めた、${scope}で書かない行為・出来事。厳守)】
${explainForbidden(items)}
- 禁止事項は、設定資料やこれまでの話よりも優先する。設定資料やこれまでの話に禁じた行為があっても、${scope}の本文にそれが書かれていないことを問題として挙げない。
- どの指摘でも、replacement に禁じた行為を書き込まない。描写を足す、具体的にする、設定資料に合わせるといった修正でも、禁じた行為を新たに入れない。
- 禁じた行為に当たらない形で触れている箇所(在庫を確かめる、置いてある、名前を口にするなど)は、問題として挙げず、消したり言い換えたりもしない。`;
}

/** 本文の文が、禁止事項の行為に当たるかを判定する(語が出てくるだけでは違反にしない) */
export function forbiddenJudgePrompt(story: Story, ci: number, targets: { before: string; text: string; after: string }[]): ChatMessage[] {
  const items = forbiddenOf(story, ci);
  return [
    { role: "system", content: `あなたは小説の校閲者です。本文が作者の決めた禁止事項に反しているかを判定します。出力はJSONのみ。` },
    {
      role: "user",
      content: `【禁止事項(${forbiddenScope(story)}で書かない行為・出来事)】
${explainForbidden(items)}

次の各【判定する文】が、禁止事項の行為・出来事を書いているか判定してください。前後の文は、判定の参考です。
- 禁じた行為をしている、している最中、した結果として書かれている場合だけ violates を true にする(例:「唐辛子の使用」なら、唐辛子を料理に入れる・刻んで加える・唐辛子入りの料理を作るなど)。
- 物の名前が出てくるだけ、在庫を確かめる、置いてある、使わないと決める、使わなかったと書くなど、禁じた行為に当たらない場合は false にする。
- item には当たる禁止事項の項目をそのまま、当たらない場合は空文字を入れる。reason には理由を20字程度で。
- results には、すべての id について1つずつ入れる。

${targets
  .map((t, i) => `■id ${i}\n${t.before.trim() ? `(前の文)${t.before.trim()}\n` : ""}【判定する文】${t.text.trim()}${t.after.trim() ? `\n(後の文)${t.after.trim()}` : ""}`)
  .join("\n\n")}`,
    },
  ];
}

/** 章の中の1場面だけを、それより前の展開と照らして点検する */
function sceneConsistencyPrompt(story: Story, ci: number, si: number): ChatMessage[] {
  const scope = sceneScope(story, ci, si);
  const prev = story.chapters
    .slice(0, ci)
    .map((c, i) => `第${i + 1}章:${c.digest || c.plan}`)
    .join("\n");
  const previous = story.shared?.previous;
  return [
    { role: "system", content: `あなたは小説の校閲者です。本文と設定資料の矛盾を点検します。出力はJSONのみ。` },
    {
      role: "user",
      content: `【設定資料】
${bibleToText(story.bible)}
${revisionRules(story, ci)}
${previous && ci === 0 ? `【前の話までのあらすじ】\n${previous}\n\n` : ""}${prev ? `【これまでの章の要約】\n${prev}\n\n` : ""}${scope.before ? `【この場面より前の本文(参考。点検の対象ではない)】\n${tail(scope.before, 2500)}\n\n` : ""}【点検する本文:${scope.label}】
${scope.text}

【点検する本文】に、次のような問題がないか点検してください。
- 設定資料と食い違う人物の名前・呼称・年齢・外見・口調・能力・所持品・地名。
- それより前の展開や、この場面の中の出来事との時系列・事実の矛盾(死んだはずの人物が登場する、場所や時間の食い違いなど)。
- 人物の呼び方や一人称の突然のブレ。${forbiddenCheck(story, ci)}${scope.acquire.length ? `\n${scope.acquire.join("\n")}` : ""}

${bracketRules(story)}
見つかった問題だけを issues に列挙してください(最大10件)。参考の本文の中の問題は挙げないでください。
- quote:【点検する本文】の該当箇所を、一字一句そのまま、10〜40字程度で抜き出す(本文中に1回しか現れない部分にする)。
- problem:何が問題かを簡潔に。
- replacement:quote を置き換える修正案(quote と同じ範囲を直した文字列)。置き換えで直せない場合は空文字にする。
問題がなければ issues は空配列にしてください。`,
    },
  ];
}

/** 本文(章、または1場面)に、物語全体での決まり事に反する箇所がないかを点検する */
export function rulesCheckPrompt(story: Story, ci: number, si?: number): ChatMessage[] {
  const ch = story.chapters[ci];
  const scope = si === undefined ? undefined : sceneScope(story, ci, si);
  const forbidden = forbiddenOf(story, ci);
  const names = story.bible.characters.map((c) => `${c.name}${c.role ? `(${c.role})` : ""}`).join("、");
  const text = scope?.text ?? ch.body;
  const lines = (story.lines ?? []).filter((l) => hasLine(text, l)).map(lineQuoted);
  return [
    { role: "system", content: `あなたは小説の校閲者です。本文が、作者の決めた決まり事に沿っているかを点検します。出力はJSONのみ。` },
    {
      role: "user",
      content: `【物語全体での決まり事】
${numberedRules(rulesOf(story))}

【設定資料の登場人物】
${names || "(なし)"}
${revisionRules(story, ci)}
${scope?.before ? `【この場面より前の本文(参考。点検の対象ではない)】\n${tail(scope.before, 2500)}\n\n` : ""}【点検する本文:${scope?.label ?? `第${ci + 1}章「${ch.title}」`}】
${text}
${lines.length ? `\n【作者が指定したセリフ(一字も変えない)】\n${lines.map((l) => `- ${l}`).join("\n")}\n` : ""}${
        forbidden.length ? `\n【禁止事項(作者が決めた、書かない行為・出来事)】\n${explainForbidden(forbidden)}\n` : ""
      }${bracketRules(story)}
【点検する本文】のうち、決まり事に反している箇所だけを issues に挙げてください(最大10件)。
- 「〜すること」は、当てはまる場面なのにしていない箇所、「〜しないこと」は、している箇所を挙げる。
- 決まり事に関係のない問題(誤字、文章の質、設定との食い違い)は挙げない。反しているかはっきりしないものも挙げない。決まり事を文字どおりより広げて当てはめない(人物の名前の決まりは、一人の人物として話す・動く人だけが対象で、「村人たち」「人々」「子供たち」のような集団や群衆の描写は反していない)。
- 決まり事が当てはまるものが出てこないだけなら、反していることにはならない。話全体を見ないと分からない決まり事(話のどこかで必ず何かをする、など)は、${si === undefined ? "この章" : "この場面"}になくても挙げない。
- quote:【点検する本文】の該当箇所を、一字一句そのまま、10〜60字程度で抜き出す(本文中に1回しか現れない部分にする)。
- rule:反している決まり事の番号。
- problem:どう反しているかを簡潔に。
- violates:problem を書いたうえで見直し、本当に反していれば true、反していなければ false。
- conflict:${
        lines.length || forbidden.length
          ? "指定したセリフや禁止事項は、決まり事より優先する。指定したセリフの言葉そのものが決まり事に反しているか、禁止事項を守るとその決まり事を守れない箇所なら true。どちらも守ったまま直せる箇所なら false。"
          : "必ず false にする。"
      }
- replacement:quote を置き換える修正案(quote と同じ範囲を、決まり事に沿うように直した文字列)。前後の本文にそのままつながるようにする。同じ人物・物は、どの修正案でも同じ名前・呼び方にし、本文や設定資料に名前があればそれを使う。セリフの括弧の種類は変えない。置き換えで直せない場合は空文字にする。${lines.length ? "\n- replacement で、指定したセリフを変えない。" : ""}${
        forbidden.length ? "\n- replacement に、禁止事項の行為・出来事を書き込まない。" : ""
      }
反している箇所がなければ issues は空配列にしてください。`,
    },
  ];
}

/** 短編集の共通の登場人物(と世界観)を考える */
export function castPrompt(opts: {
  title: string;
  keywords: string[];
  note: string;
  world: string;
  existing: string[];
  count: number;
  /** 物語全体での決まり事 */
  rules?: string[];
}): ChatMessage[] {
  return [
    {
      role: "system",
      content: `${EDITOR}連作短編集で、複数の話にまたがって登場するレギュラーの登場人物を考えます。出力はJSONのみ。`,
    },
    {
      role: "user",
      content: `次の短編集に登場するレギュラーの登場人物を${opts.count}名考えてください。

短編集のタイトル:${opts.title || "(未定)"}
キーワード:${opts.keywords.join("、") || "(なし)"}
${opts.note.trim() ? `補足の希望:${opts.note.trim()}\n` : ""}${opts.world.trim() ? `世界観:${opts.world.trim()}\n` : ""}${opts.existing.length ? `既にいるレギュラー:${opts.existing.join("、")}(この人物たちと関係を持たせ、名前を重複させない)\n` : ""}
【条件】
- どの話にも登場させやすく、話ごとに違う一面を見せられる魅力的な人物にする(企画ID:${rand()})。
- 各人物について name(日本語表記の氏名)、reading(読み仮名)、role(短編集での役割)、age、appearance(外見)、personality(性格)、speech(口調・一人称・二人称の呼び方の例)、background(経歴)、relations(他のレギュラーとの関係)を具体的に。bracket はセリフの括弧で、ふつうに声に出して話す人物は「」。念話・テレパシー・人ならざる存在の声など特別な話し方をする人物だけ『』、機械音声やシステムなどは【】にする。
- world:${opts.world.trim() ? "与えられた世界観をそのまま返す。" : "短編集全体の舞台・世界観を150〜300字で考える。"}${rulesBlock(opts.rules, "人物の名前・設定と世界観を、決まり事に沿って考える。")}`,
    },
  ];
}

/** 1話の本文から、共通の設定(登場人物・場所・品物・用語)に起きた変化を抜き出す */
export function castChangesPrompt(story: Story, names: string[]): ChatMessage[] {
  const body = story.chapters.map((c) => c.body).join("\n\n");
  // この話の設定資料に追記された内容(本文で判明した事実)も手がかりとして渡す
  const b = story.bible;
  const notes = [...b.characters, ...b.places, ...b.items, ...b.terms]
    .filter((x) => names.includes(x.name) && x.notes?.trim())
    .map((x) => `- ${x.name}:${x.notes.trim()}`)
    .join("\n");
  return [
    { role: "system", content: `${EDITOR}連作短編集の設定管理担当として、話をまたいで引き継ぐ情報を整理します。出力はJSONのみ。` },
    {
      role: "user",
      content: `次は短編「${story.title}」の本文です。短編集の共通の設定(${names.join("、")})のそれぞれについて、この話で起きた出来事・状態や関係の変化・持ち主や場所の変化・新たに判明した事実を、後の話へ引き継ぐ情報として、1件につき1〜3文(120字以内)でまとめてください。
- 本文に書かれていないことは書かない。
- この話に登場しなかったものや、引き継ぐべき変化がないものは含めない。
- 後の話を書く人が知らないと矛盾が起きる事実(壊れた、失った、手に入れた、正体が分かった、関係が変わった など)を優先する。
- name は上の表記と完全に同じにする。
${notes ? `\n【この話の設定資料に追記された内容(参考)】\n${notes}\n` : ""}
【本文】
${body}`,
    },
  ];
}

/** 短編集の共通の設定(場所・品物・用語)を考える */
export function entriesPrompt(opts: {
  kind: "places" | "items" | "terms";
  title: string;
  keywords: string[];
  note: string;
  world: string;
  cast: string[];
  existing: string[];
  count: number;
  /** 物語全体での決まり事 */
  rules?: string[];
}): ChatMessage[] {
  const what = {
    places: "何度も舞台になる場所",
    items: "物語の鍵になる重要な品物・道具",
    terms: "固有の用語・組織・決まりごと",
  }[opts.kind];
  return [
    { role: "system", content: `${EDITOR}連作短編集で、複数の話にまたがって登場する共通の設定を考えます。出力はJSONのみ。` },
    {
      role: "user",
      content: `次の短編集で使う、${what}を${opts.count}件考えてください。

短編集のタイトル:${opts.title || "(未定)"}
キーワード:${opts.keywords.join("、") || "(なし)"}
${opts.note.trim() ? `補足の希望:${opts.note.trim()}\n` : ""}${opts.world.trim() ? `世界観:${opts.world.trim()}\n` : ""}${opts.cast.length ? `レギュラーの登場人物:${opts.cast.join("、")}\n` : ""}${opts.existing.length ? `既にある設定:${opts.existing.join("、")}(重複させない)\n` : ""}
【条件】
- どの話でも同じものとして登場させられるよう、名称と設定をはっきり決める(企画ID:${rand()})。
- name は名称、description は外見・特徴・由来・できること/できないことなどを80〜160字で具体的に。${rulesBlock(opts.rules, "名称と説明を、決まり事に沿って考える。")}`,
    },
  ];
}

/** 書いた場面に、指定のセリフを組み込んで書き直す */
export function insertLinePrompt(
  story: Story,
  scene: string,
  lines: string[],
  order: string[] = [],
  early: string[] = [],
  ci = 0,
): ChatMessage[] {
  return [
    {
      role: "system",
      content: `${EDITOR}小説の一場面を、指定されたセリフを含むように手直しします。\n\n【設定資料】\n${bibleToText(story.bible)}\n\n${STYLE_GUIDE}`,
    },
    {
      role: "user",
      content: `次の場面の本文は、作者が指定したセリフの決まりを守れていません。場面の流れ・長さ・文体をできるだけ保ったまま、下の決まりを守るように会話を足すか直して、場面全体を書き直してください。
${lines.length ? `\n【必ず入れるセリフ】\n${linesText(lines)}\n` : ""}${
        early.length
          ? `\n【この場面から取り除くセリフ】\n${linesText(early)}\n- これらは後の場面で使うセリフなので、この場面では言わせない。別の言葉に置き換えるか、その会話を削る。\n`
          : ""
      }
- 括弧の中の言葉は一字一句変えない(言い換え・省略・語尾の変更をしない)。括弧の種類(「」『』【】)も指定どおりにする。
- 話者が書かれている場合はその人物に言わせる。${
        order.length > 1 ? `\n- この場面のセリフは、次の順番で登場させる:\n${linesText(order)}` : ""
      }
- それ以外の部分はなるべく変えない。場面を短くしない。
${rulesBlock(rulesOf(story), "書き足す会話や書き直す文でも、決まり事を守る。")}${forbiddenRules(story, ci)}
【場面の本文】
${scene}

書き直した場面の本文のみを出力してください。`,
    },
  ];
}

/** カクヨム連載:場面(=連載1回分)ごとのサブタイトルを考える */
export function subtitlesPrompt(story: Story): ChatMessage[] {
  const ch = story.chapters[0];
  const n = story.shared?.serial ? `第${story.shared.serial.index + 1}話` : "この話";
  return [
    { role: "system", content: `${EDITOR}Web連載小説の各回のサブタイトルを考えます。出力はJSONのみ。` },
    {
      role: "user",
      content: `連載小説の${n}「${story.title}」は、次の${ch.beats.length}回に分けて投稿します。各回のサブタイトルを考えてください。

【この話のあらすじ】
${story.synopsis}

【各回の内容】
${ch.beats.map((b, i) => `${i + 1}回目:${b}`).join("\n")}

【条件】
- titles に、${ch.beats.length}個のサブタイトルを順番に入れる(要素数は必ず${ch.beats.length})。
- 各回の内容が伝わり、読みたくなる、Web小説らしいサブタイトルにする。1つ20字以内。
- 結末やどんでん返しをそのまま書いてネタバレしない。
- 「第1回」などの番号や、かぎ括弧は付けない。${rulesBlock(rulesOf(story), "サブタイトルに当てはまる決まり事(言葉の使い方や表記など)があれば守る。")}`,
    },
  ];
}

/** カクヨム連載:キャッチコピー・紹介文・タグを考える */
export function kakuyomuPrompt(opts: {
  title: string;
  genre: string;
  world: string;
  keywords: string[];
  cast: string[];
  episodes: { title: string; synopsis: string }[];
  catchcopyMax: number;
  tagsMax: number;
  /** 別に必ず付けるタグ(生成するタグには含めない) */
  fixedTags?: string[];
}): ChatMessage[] {
  return [
    {
      role: "system",
      content: `${EDITOR}小説投稿サイト「カクヨム」に連載する作品の、キャッチコピー・紹介文・タグを考えます。出力はJSONのみ。`,
    },
    {
      role: "user",
      content: `次の連載作品の、カクヨム掲載用の情報を考えてください。

作品名:${opts.title || "(未定)"}
ジャンル:${opts.genre || "(未定)"}
キーワード:${opts.keywords.join("、") || "(なし)"}
${opts.world.trim() ? `世界観:${opts.world.trim()}\n` : ""}${opts.cast.length ? `主な登場人物:${opts.cast.join("、")}\n` : ""}
【各話の内容】
${opts.episodes.length ? opts.episodes.map((e, i) => `第${i + 1}話「${e.title}」:${e.synopsis}`).join("\n") : "(まだ決まっていません。上の情報から考えてください)"}

【条件】
- catchcopy:作品の魅力が一目で伝わるキャッチコピー。必ず${opts.catchcopyMax}字以内(空白・記号も1字と数える)。
- introduction:作品の紹介文。300〜600字。主人公と状況、物語の目的や謎、読みどころを伝え、続きを読みたくなるようにする。結末は書かない。段落は改行で区切る。
- tags:作品のタグ。${opts.tagsMax}個以内。ジャンル・題材・雰囲気・主人公の属性など、読者が検索しそうな短い言葉にする。1つのタグに空白や「#」を含めない。${
        opts.fixedTags?.length ? `「${opts.fixedTags.join("」「")}」は別に必ず付けるので、tags には含めない。` : ""
      }`,
    },
  ];
}

/** 連載の名前(作品名)の案を考える */
export function seriesTitlePrompt(opts: {
  current: string;
  genre: string;
  world: string;
  keywords: string[];
  note: string;
  cast: string[];
  episodes: { title: string; synopsis: string }[];
  count: number;
}): ChatMessage[] {
  return [
    {
      role: "system",
      content: `${EDITOR}小説投稿サイト「カクヨム」に連載する作品の、作品名を考えます。出力はJSONのみ。`,
    },
    {
      role: "user",
      content: `次の連載作品の作品名の案を${opts.count}個考えてください。

ジャンル:${opts.genre || "(未定)"}
キーワード:${opts.keywords.join("、") || "(なし)"}
${opts.note.trim() ? `補足の希望:${opts.note.trim()}\n` : ""}${opts.world.trim() ? `世界観:${opts.world.trim()}\n` : ""}${opts.cast.length ? `主な登場人物:${opts.cast.join("、")}\n` : ""}${opts.current.trim() ? `今の作品名:${opts.current.trim()}(これとは違う案にする)\n` : ""}
【各話の内容】
${opts.episodes.length ? opts.episodes.map((e, i) => `第${i + 1}話「${e.title}」:${e.synopsis}`).join("\n") : "(まだ決まっていません。上の情報から考えてください)"}

【条件】
- 一覧で目に留まり、内容と読みどころが伝わる、Web小説らしい作品名にする。
- 長めの説明的なタイトル(〜したら〜だった件、など)、短く印象的なタイトル、「タイトル 〜副題〜」の形などを混ぜ、案ごとに方向性を変える。
- 1つの案は50字以内。結末やネタバレは含めない。
- titles に案を${opts.count}個入れる。括弧(「」『』)で囲まない。`,
    },
  ];
}

/**
 * 行頭から始まるセリフに番号を付けて、それぞれの話し手を答えてもらう。
 * 括弧の種類が見えるとモデルはそれで話し手を決めてしまい、書き間違いに気づけないので、
 * 判定する行の括弧はすべて〈〉に置き換えて、種類を伏せて渡す。
 * text は点検する範囲の本文。
 */
export function bracketCheckPrompt(story: Story, text: string): ChatMessage[] {
  const speakers = bracketSpeakers(story).filter((n) => n !== OTHER_SPEAKER);
  const targets = dialogueLines(text);
  const at = new Map(targets.map((d, k) => [d.line, { d, id: k + 1 }]));
  const numbered = text
    .split("\n")
    .map((l, i) => {
      const hit = at.get(i);
      if (!hit) return l;
      const { d, id } = hit;
      return `[${id}] 〈${d.inner}〉${l.slice(d.inner.length + 2)}`;
    })
    .join("\n");
  const about = (name: string) => {
    const c = story.bible.characters.find((x) => x.name === name);
    if (!c) return `- ${name}`;
    const detail = [c.role, c.speech && `口調:${c.speech.slice(0, 60)}`].filter(Boolean).join("。");
    return `- ${name}${detail ? `(${detail})` : ""}`;
  };
  return [
    { role: "system", content: `あなたは小説の校閲者です。セリフの話し手を判定します。出力はJSONのみ。` },
    {
      role: "user",
      content: `次の本文の、番号の付いた行([1]〜[${targets.length}])のすべてについて、話し手を答えてください。

【話し手の候補】
${speakers.map(about).join("\n")}

【本文】(行頭の [番号] が判定する行です。話した言葉は〈〉で示しています)
${numbered}

【判定のしかた】
- 言葉の内容・口調・前後の流れ・地の文から、1行ずつ判断してください。続いている行でも、話し手が同じとは限りません。
- その場の人物に話しかけているのか、配信や掲示板を外から見ている人の反応なのかを区別してください。
- 記者・通行人・冒険者など、その場で声を出している名前のない人は「${COMMON_SPEAKERS[0]}」です。配信や掲示板を見ている人とは区別してください。
- 「警告:」「視聴者数:」のような、数値や状態を知らせる機械的な文は「${COMMON_SPEAKERS[1]}」です。
- 名前を呼ばれている人は話し手ではありません(「まるるん！」は、まるるんに呼びかけている別の人のセリフです)。
- 地の文の語り手(「あたし」「俺」など)が声に出したセリフは、語り手である登場人物のものです。
- 頭の中で思ったこと、想像した言葉、うわさや引用、書名や呼び名など、その場で実際に話されていないものは「${OTHER_SPEAKER}」にします。
- 判断できないものも「${OTHER_SPEAKER}」にします。
- id:行の番号。speaker:次のどれか(${bracketSpeakers(story).join(" / ")})。`,
    },
  ];
}

// ---------------------------------------------------------------- 本文への指摘

/** 直し方の呼び方 */
export const FIX_MODE_LABEL: Record<FixMode, string> = { partial: "部分修正", scene: "場面の書き直し", episode: "1話の書き直し" };

/** 書き直しの間だけ渡す、作者の修正の指示(執筆と校閲の両方で使う) */
export function revisionRules(story: Story, ci: number): string {
  const r = story.chapters[ci]?.revision?.trim();
  if (!r) return "";
  return `
【作者の修正の指示(最優先)】
${r}
- この指示は、設定資料・これまでの展開・直前の本文よりも優先する。設定資料やこれまでの本文に指示と食い違う内容があっても、指示に従う。
- ただし、禁止事項と指定のセリフの決まりは、これまでどおり守る。${rulesOf(story).length ? "物語全体での決まり事も、この指示とはっきり食い違うところ以外は守る。" : ""}
`;
}

/** 書き直しで渡す修正の指示を作る */
export function revisionText(c: Pick<Correction, "note" | "quote">, change: string): string {
  return [
    `- 指摘:${c.note.trim()}`,
    c.quote.trim() && `- 指摘された箇所(直す前の本文):「${c.quote.trim().slice(0, 300)}」`,
    change.trim() && `- 修正で正しくなる事実:${change.trim()}`,
  ]
    .filter(Boolean)
    .join("\n");
}

/** 設定資料の項目のうち、「追記」(本文で判明したこと)があるもの */
function notesText(b: Bible): string {
  return [...b.characters, ...b.places, ...b.items, ...b.terms]
    .filter((x) => x.notes?.trim())
    .map((x) => `- ${x.name}:${x.notes.trim()}`)
    .join("\n");
}

function beatsText(beats: string[], titles?: string[]): string {
  return beats.map((b, i) => `${i + 1}. ${titles?.[i] ? `【${titles[i]}】` : ""}${b}`).join("\n");
}

/** 指摘の内容から、直し方(部分修正・場面の書き直し・1話の書き直し)を提案してもらう */
export function fixSuggestPrompt(story: Story, c: Correction): ChatMessage[] {
  const ch = story.chapters[0];
  const scenes = splitScenes(ch?.body ?? "");
  const scene = c.scene !== undefined ? scenes[c.scene] : undefined;
  return [
    { role: "system", content: `${EDITOR}作者から本文への指摘を受けて、どの範囲を直すのがよいかを判断します。出力はJSONのみ。` },
    {
      role: "user",
      content: `連載小説の1話「${story.title}」への作者の指摘です。

【この話のあらすじ】
${story.synopsis}

【この話の場面構成】
${beatsText(ch?.beats ?? [])}

${c.quote.trim() ? `【指摘された箇所(場面${(c.scene ?? 0) + 1})】\n「${c.quote.trim()}」\n\n` : "【指摘の範囲】話全体\n\n"}${scene ? `【その場面の本文】\n${scene}\n\n` : ""}【作者の指摘】
${c.note.trim()}

この指摘を直すには、次のどれがよいかを選んでください。
- partial(部分修正):名前・数字・言い回し・小さな事実の誤りなど、指摘された箇所(またはいくつかの文)を置き換えれば、前後とつじつまが合うもの。
- scene(場面の書き直し):1つの場面の出来事や流れを変える必要があるが、ほかの場面には影響しないもの。
- episode(1話の書き直し):人物の行動の結果(同行する・離脱する・死ぬ・手に入れる・失うなど)や話の筋が変わり、いくつもの場面にかかわるもの。
- 迷ったら、指摘を確実に直せる、より広い直し方を選ぶ。
- mode:上のどれか。scene:mode が scene のとき書き直す場面の番号(1始まり)。それ以外は0。reason:そう判断した理由を60字以内で。`,
    },
  ];
}

/** 指摘にあわせて、あらすじ・構成・設定資料の追記を見直し、修正で正しくなる事実をまとめてもらう */
export function fixPlanPrompt(story: Story, c: Correction, mode: FixMode): ChatMessage[] {
  const ch = story.chapters[0];
  const notes = notesText(story.bible);
  return [
    { role: "system", content: `${EDITOR}作者の指摘に合わせて、連載小説の1話の構成と設定資料を見直します。出力はJSONのみ。` },
    {
      role: "user",
      content: `連載小説の1話「${story.title}」を、作者の指摘に沿って${FIX_MODE_LABEL[mode]}で直します。

${story.shared?.previous ? `【前の話までのあらすじ】\n${story.shared.previous}\n\n` : ""}【この話のあらすじ】
${story.synopsis}

【この話の章のあらすじ】
${ch?.plan ?? ""}

【この話の場面構成(全${ch?.beats.length ?? 0}場面)】
${beatsText(ch?.beats ?? [])}
${notes ? `\n【設定資料の追記(本文で判明したこと)】\n${notes}\n` : ""}
${c.quote.trim() ? `【指摘された箇所(場面${(c.scene ?? 0) + 1})】\n「${c.quote.trim()}」\n\n` : ""}【作者の指摘】
${c.note.trim()}

【出力】
- change:この修正で正しくなる事実を、後の話を書く人が守るべき形で、1〜3文(150字以内)で書く。例:「サイゼはレオンに同行せず、村に残った。以後、レオンの一行は火と水の魔法を使えない」。指摘が表記や言い回しだけの場合は、その内容を書く。
- synopsis・plan:指摘と食い違う部分だけを直した全文。直す必要がなければ、元の文をそのまま返す。
- beats:場面構成。要素数は必ず${ch?.beats.length ?? 0}にする。指摘と食い違う場面だけを直し、ほかの場面は元の文をそのまま返す。${mode === "partial" ? "部分修正なので、出来事は変えず、指摘された事実の書き方だけを直す。" : ""}
- notes:設定資料の追記のうち、指摘と食い違うものを直した全文(name は上の表記と同じ)。直す必要のあるものだけを入れ、なければ空配列。
- 作者の指摘を、設定資料やこれまでの本文より優先する。${forbiddenOf(story, 0).length ? `\n- 禁止事項(${forbiddenOf(story, 0).join("、")})に当たる出来事は、構成にも入れない。` : ""}${rulesForFix(rulesOf(story))}`,
    },
  ];
}

/** 選んだ範囲だけを、指摘に沿って書き直してもらう */
export function fixPassagePrompt(story: Story, c: Correction, scene: string, keepLines: string[]): ChatMessage[] {
  const at = c.offset ?? scene.indexOf(c.quote);
  const before = at >= 0 ? scene.slice(Math.max(0, at - 600), at) : "";
  const after = at >= 0 ? scene.slice(at + c.quote.length, at + c.quote.length + 400) : "";
  const items = forbiddenOf(story, 0);
  return [
    { role: "system", content: `${EDITOR}作者の指摘に沿って、小説の本文の一部だけを書き直します。出力はJSONのみ。` },
    {
      role: "user",
      content: `【設定資料】
${bibleToText(story.bible)}
${revisionRules(story, 0)}
【直す箇所の前の本文】
${before || "(なし)"}

【直す箇所】
${c.quote}

【直す箇所の後の本文】
${after || "(なし)"}

【作者の指摘】
${c.note.trim()}

【直す箇所】だけを、作者の指摘に沿って書き直してください。
- replacement:【直す箇所】と置き換える文章。前後の本文にそのままつながるようにする。前後の本文の内容を繰り返さない。
- 段落の区切りは改行1つ。空行を入れない。文体・口調・視点は前後に合わせる。
- 指摘と関係のないところは変えない。${keepLines.length ? `\n- 次のセリフは作者が指定したものなので、一字も変えずに残す:${keepLines.join("")}` : ""}${
        items.length ? `\n- 禁止事項(書かない行為・出来事)を書き込まない。\n${explainForbidden(items)}` : ""
      }${rulesForFix(rulesOf(story))}`,
    },
  ];
}

/** 範囲を決めずに部分修正で直すとき、話全体から直す箇所を挙げてもらう */
export function fixEditsPrompt(story: Story, c: Correction): ChatMessage[] {
  const scenes = splitScenes(story.chapters[0]?.body ?? "");
  const items = forbiddenOf(story, 0);
  return [
    { role: "system", content: `あなたは小説の校閲者です。作者の指摘に沿って、本文の直す箇所と修正案を挙げます。出力はJSONのみ。` },
    {
      role: "user",
      content: `【設定資料】
${bibleToText(story.bible)}
${revisionRules(story, 0)}
【本文】(■で始まる行は場面の区切りの見出しで、本文ではありません)
${scenes.map((s, i) => `■場面${i + 1}\n${s}`).join("\n\n")}

【作者の指摘】
${c.note.trim()}

作者の指摘を直すために置き換える必要がある箇所を、すべて issues に挙げてください(最大12件)。
- quote:本文の該当箇所を、一字一句そのまま抜き出す(本文中に1回しか現れない部分。1〜3文程度)。■の見出しは含めない。
- problem:指摘とどう食い違っているかを簡潔に。
- replacement:quote と置き換える文章。前後の本文にそのままつながるようにする。
- 指摘と関係のない箇所は挙げない。${items.length ? `\n- replacement に禁止事項(書かない行為・出来事)を書き込まない。\n${explainForbidden(items)}` : ""}${rulesForFix(rulesOf(story))}`,
    },
  ];
}

/** 前の話の修正の内容 */
function impactSource(src: ImpactSourceText): string {
  return `【前の話で作者が行った修正】
${src.title ? `「${src.title}」の本文を直しました。` : ""}修正で正しくなった事実(これが正しい):
${src.change.trim()}`;
}

export type ImpactSourceText = { title: string; change: string };

/** 後の話の1場面に、前の話の修正と食い違う箇所がないかを点検する */
export function impactPrompt(story: Story, si: number, src: ImpactSourceText): ChatMessage[] {
  const ch = story.chapters[0];
  const scenes = splitScenes(ch?.body ?? "");
  const before = scenes.slice(0, si).join("\n\n");
  return [
    { role: "system", content: `あなたは連載小説の校閲者です。前の話の修正によって、後の話の本文に矛盾が生じていないかを点検します。出力はJSONのみ。` },
    {
      role: "user",
      content: `${impactSource(src)}

${story.shared?.previous ? `【前の話までのあらすじ(修正後)】\n${story.shared.previous}\n\n` : ""}【この話「${story.title}」の場面構成】
${beatsText(ch?.beats ?? [])}

${before ? `【この場面より前の本文(参考。点検の対象ではない)】\n${tail(before, 1500)}\n\n` : ""}【点検する本文:場面${si + 1}】
${scenes[si] ?? ""}

【点検する本文】のうち、上の「修正で正しくなった事実」と食い違う箇所だけを issues に挙げてください(最大10件)。
- 例:同行しなくなった人物が一緒にいる・話している・その人物の力(魔法や技能)を使っている、死ななくなった人物が死んだことになっている、手に入れなかった物を持っている、など。
- 修正と関係のない問題(文章の質、ほかの設定との食い違い)は挙げない。物の名前や人物の名前が出てくるだけで、食い違っていない箇所も挙げない。
- quote:【点検する本文】の該当箇所を、一字一句そのまま抜き出す(本文中に1回しか現れない部分。1〜3文程度)。
- problem:何と食い違うかを簡潔に。
- replacement:quote と置き換えて矛盾をなくす文章(前後にそのままつながるもの)。置き換えだけでは直せない場合は空文字。
- rewrite:食い違いが場面の出来事の中心にあり、置き換えでは直せず、場面を書き直す必要があれば true。
- reason:判断の理由を60字以内で。食い違いがなければ issues は空配列、rewrite は false。${
        forbiddenOf(story, 0).length ? `\n- replacement に禁止事項(書かない行為・出来事)を書き込まない。\n${explainForbidden(forbiddenOf(story, 0))}` : ""
      }${rulesForFix(rulesOf(story))}`,
    },
  ];
}

/** 後の話のあらすじ・構成・設定資料の追記が、前の話の修正と食い違っていないかを点検する */
export function impactOutlinePrompt(story: Story, src: ImpactSourceText): ChatMessage[] {
  const ch = story.chapters[0];
  const notes = notesText(story.bible);
  return [
    { role: "system", content: `あなたは連載小説の編集者です。前の話の修正によって、後の話の企画や設定に矛盾が生じていないかを点検します。出力はJSONのみ。` },
    {
      role: "user",
      content: `${impactSource(src)}

【この話「${story.title}」のあらすじ】
${story.synopsis}
${ch ? `\n【この話の章のあらすじ】\n${ch.plan}\n\n【この話の場面構成(全${ch.beats.length}場面)】\n${beatsText(ch.beats)}\n` : ""}${notes ? `\n【この話の設定資料の追記】\n${notes}\n` : ""}
上の内容に、「修正で正しくなった事実」と食い違うところがあるかを判定してください。
- conflict:食い違いがあれば true。物の名前や人物の名前が出てくるだけで、食い違っていなければ false。
- reason:判断の理由を80字以内で。
- conflict が true のとき:synopsis・plan は食い違う部分だけを直した全文、beats は要素数を${ch?.beats.length ?? 0}のまま食い違う場面だけを直した全体、notes は食い違う追記だけを直した全文(name は上の表記と同じ)。直す必要がないものは、元の文をそのまま返す(notes は空配列)。
- conflict が false のとき:synopsis・plan は空文字、beats・notes は空配列。${
        forbiddenOf(story, 0).length ? `
- 直した synopsis・plan・beats に、この話の禁止事項(${forbiddenOf(story, 0).join("、")})に当たる出来事を入れない。` : ""
      }${rulesForFix(rulesOf(story))}`,
    },
  ];
}
