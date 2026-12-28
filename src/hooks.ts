import { useCallback, useEffect, useRef, useState } from "react";
import type { Anthology, Concept, Doc, Settings, Story } from "./types";
import { isAnthology } from "./types";
import { deleteStory, isUndecided, loadStory, saveStory } from "./lib/storage";
import { historyKeyOf, pullConcept, runTask, summarizeCastChanges, type Ctx, type Task } from "./lib/pipeline";
import type { ConceptRequest } from "./lib/prompts";
import { runAssist, type AssistRun, type AssistTask } from "./lib/assist";
import { comfyIsLocal } from "./lib/comfy";
import { historyOf, settleImpacts } from "./lib/correction";
import { onlyUnchecked } from "./lib/issues";
import { applyConcept, conceptRequestFor, hasOpenIssues, historyTargets, isSeries, recordHistory, sharedContextFor } from "./lib/anthology";

export interface RunState {
  /** 実行中のドキュメント(長編または短編集)の id */
  docId: string | null;
  /** 実行中の物語の id(短編集の場合は話の id) */
  storyId: string | null;
  running: boolean;
  stage: string;
  stream: string;
  logs: string[];
  error: string;
}

/** 実行する作業の単位。episode を指定すると短編集のその話が対象になる。 */
export interface Job {
  task: Task;
  episode?: number;
  /** 短編集の話で、概要が未決定ならあらすじを自動で作ってから生成する(おまかせ生成) */
  auto?: boolean;
  /** 短編集の話で、生成はせずに経緯の更新だけを行う */
  historyOnly?: boolean;
}

/** 画像の作業の状態 */
export interface ArtJob {
  docId: string;
  itemId: string;
  stage: string;
  error: string;
}

/** ガチャで引いた案 */
export interface Pull {
  concept: Concept;
  keywords: string[];
  note: string;
  /** 使ってほしいセリフ */
  lines: string[];
  /** 禁止事項(この話で書かないこと。入力のまま) */
  forbidden?: string;
  /** 複製元・やり直し前の案 */
  origin?: boolean;
}

/** 話ごとのガチャの進み具合と、これまでに引いた案(新しい順) */
export interface GachaRun {
  busy: boolean;
  error: string;
  pulls: Pull[];
}

const NO_GACHA: GachaRun = { busy: false, error: "", pulls: [] };

const clock = (d: Date) => d.toLocaleTimeString("ja-JP", { hour12: false });

function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}秒`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}分${s % 60}秒`;
  return `${Math.floor(m / 60)}時間${m % 60}分`;
}

const IDLE: RunState = { docId: null, storyId: null, running: false, stage: "", stream: "", logs: [], error: "" };

/**
 * 開いているドキュメント(長編または短編集)の保持・自動保存と、生成パイプラインの実行を担う。
 * 画面を移動しても生成が続くよう、App 直下で使う。
 */
export function useStoryManager(settings: Settings) {
  const [doc, setDoc] = useState<Doc | null>(null);
  const [run, setRun] = useState<RunState>(IDLE);
  const ref = useRef<Doc | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const abort = useRef<AbortController | null>(null);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  /** ComfyUI が同じ PC で、小説用のモデルと GPU を取り合う */
  const sameGpu = () => comfyIsLocal(settingsRef.current.comfyUrl);
  const [artJob, setArtJob] = useState<ArtJob | null>(null);
  const artAbort = useRef<AbortController | null>(null);

  const flush = useCallback(async () => {
    window.clearTimeout(timer.current);
    timer.current = undefined;
    if (ref.current) await saveStory(ref.current);
  }, []);

  const mutate = useCallback((mutator: (draft: Doc) => void) => {
    if (!ref.current) return;
    const next = structuredClone(ref.current);
    mutator(next);
    next.updatedAt = new Date().toISOString();
    ref.current = next;
    setDoc(next);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      timer.current = undefined;
      if (ref.current) void saveStory(ref.current);
    }, 500);
  }, []);

  const open = useCallback(
    async (id: string) => {
      if (ref.current?.id === id) return;
      if (abort.current) throw new Error("生成中は別の物語を開けません。停止してから開いてください。");
      await flush();
      const s = await loadStory(id);
      ref.current = s;
      setDoc(s);
    },
    [flush],
  );

  /** 新規作成したドキュメントを保存して開く。 */
  const adopt = useCallback(
    async (s: Doc) => {
      if (abort.current) throw new Error("生成中は新しい物語を作成できません。");
      await flush();
      await saveStory(s);
      ref.current = s;
      setDoc(s);
    },
    [flush],
  );

  const close = useCallback(async () => {
    await flush();
  }, [flush]);

  /**
   * ドキュメントを削除する。開いているものを削除する場合は、保存待ちを取り消して手放す
   * (手放さないと、別の画面へ移るときの自動保存で、削除したものが保存し直されてしまう)。
   */
  const remove = useCallback(async (id: string) => {
    if (abort.current && ref.current?.id === id) throw new Error("生成中のため削除できません。停止してから削除してください。");
    if (ref.current?.id === id) {
      window.clearTimeout(timer.current);
      timer.current = undefined;
      ref.current = null;
      setDoc(null);
    }
    await deleteStory(id);
  }, []);

  /** 長編ならドキュメントそのもの、短編集なら指定した話を読み書きする窓口を返す。 */
  const select = useCallback(
    (episode?: number) => {
      if (episode === undefined) {
        return {
          get: () => ref.current as Story,
          update: (m: (s: Story) => void) => mutate((d) => m(d as Story)),
        };
      }
      return {
        get: () => (ref.current as Anthology).episodes[episode],
        update: (m: (s: Story) => void) => mutate((d) => m((d as Anthology).episodes[episode])),
      };
    },
    [mutate],
  );

  /** 作業を順番に実行する(短編集の複数話の一括生成にも使う)。 */
  const execute = useCallback(
    async (jobs: Job[]) => {
      if (!ref.current || abort.current || !jobs.length) return;
      const docId = ref.current.id;
      // 画像の作業中に小説用のモデルを GPU に載せると、ComfyUI が止まることがある(ComfyUI が同じ PC のときだけ)
      if (artAbort.current && sameGpu()) {
        setRun({ ...IDLE, docId, error: "画像の作業中は本文を生成できません。画像の作業が終わってから(または止めてから)実行してください。" });
        return;
      }
      const controller = new AbortController();
      abort.current = controller;
      setRun({ ...IDLE, docId, storyId: select(jobs[0].episode).get().id, running: true, stage: "準備中" });

      // ログには時刻を付け、工程ごとの所要時間も記録する(どこに時間がかかるかを調べるため)
      const pushLog = (msg: string) =>
        setRun((r) => ({ ...r, logs: [...r.logs.slice(-999), `${clock(new Date())}  ${msg}`] }));
      let stageLabel = "";
      let stageStart = Date.now();
      const endStage = () => {
        if (stageLabel && !stageLabel.endsWith("完了")) pushLog(`${stageLabel}  [所要 ${duration(Date.now() - stageStart)}]`);
        stageLabel = "";
      };
      const taskStart = Date.now();
      pushLog("開始");

      /** 連作短編で1話を書き終えたら、共通の設定(人物・場所・品物・用語)に起きた変化を経緯として記録する */
      const afterEpisode = async (ctx: Ctx, job: Job, recheck: boolean) => {
        const a = ref.current;
        if (!isAnthology(a) || !isSeries(a) || job.episode === undefined) return;
        // 修正を採用した後(refresh)も、書き直した本文で経緯を記録し直す
        if (!job.historyOnly && job.task.kind !== "all" && job.task.kind !== "chapter" && job.task.kind !== "refresh") return;
        const e = a.episodes[job.episode];
        const names = historyTargets(a, e);
        const written = e.chapters.length > 0 && e.chapters.every((c) => c.beats.length > 0 && c.sceneDone >= c.beats.length);
        if (!names.length || !written) return;
        // 決まり事の点検をやり直しただけで、記録済みの経緯のもとの内容から変わっていなければ、まとめ直さない
        const key = historyKeyOf(e, names);
        if (recheck && e.historyKey === key && historyOf(a, e.id).length > 0) return;
        ctx.stage("共通の設定の経緯を更新中");
        const changes = await summarizeCastChanges(ctx, names);
        mutate((d) => {
          recordHistory(d as Anthology, e.id, changes);
          const x = (d as Anthology).episodes.find((y) => y.id === e.id);
          if (x) x.historyKey = key;
        });
        ctx.log(`共通の設定の経緯を更新しました(${changes.length}件)`);
      };

      /** おまかせ生成:概要が未決定の話のあらすじを、直前までの話を踏まえて自動で作る */
      const autoConcept = async (ctx: Ctx, index: number) => {
        const a = ref.current as Anthology;
        const e = a.episodes[index];
        ctx.stage("あらすじを作成中");
        const prep = { keywords: e.keywords, note: e.note ?? "", title: e.plannedTitle ?? "", lines: e.lines ?? [], forbidden: e.forbidden };
        for (let attempt = 0; ; attempt++) {
          const c = await pullConcept(ctx.settings, conceptRequestFor(a, index, prep), ctx.signal);
          if (c.title && c.synopsis) {
            ctx.update((s) => applyConcept(s, c, prep.keywords, prep.note, prep.lines));
            ctx.log(`あらすじを作成しました:「${c.title}」`);
            return;
          }
          if (attempt >= 2) throw new Error("あらすじを作成できませんでした");
        }
      };

      try {
        for (const [n, job] of jobs.entries()) {
          const target = select(job.episode);
          const prefix = job.episode === undefined ? "" : `第${job.episode + 1}話 `;
          const storyId = target.get().id;
          setRun((r) => ({ ...r, storyId }));
          const ctx: Ctx = {
            settings: settingsRef.current,
            signal: controller.signal,
            get: target.get,
            update: target.update,
            stage: (label) => {
              endStage();
              stageLabel = prefix + label;
              stageStart = Date.now();
              setRun((r) => ({ ...r, stage: prefix + label, stream: "" }));
            },
            stream: (text) => setRun((r) => ({ ...r, stream: text })),
            log: (msg) => pushLog(prefix + msg),
          };
          if (job.episode !== undefined && isAnthology(ref.current)) {
            if (job.auto && isUndecided(target.get())) await autoConcept(ctx, job.episode);
            pushLog(`── ${prefix}「${target.get().title}」`);
            // 短編集の共通の設定・世界観・使用済みの名前を、生成の直前の状態で話に渡す
            const shared = sharedContextFor(ref.current, job.episode);
            const genre = ref.current.genre?.trim();
            target.update((s) => {
              s.shared = shared;
              // 短編集で共通のジャンルを決めている場合は、どの話もそのジャンルで書く
              if (genre) s.genre = genre;
            });
          }
          const recheck = job.task.kind === "all" && !job.historyOnly && onlyUnchecked(target.get());
          if (!job.historyOnly) await runTask(ctx, job.task);
          // 構成・本文を丸ごと作り直したら、その話の修正をもとにした後の話の確認の結果は当てはまらなくなる
          if (job.episode !== undefined && (job.task.kind === "outline" || job.task.kind === "chapter") && isAnthology(ref.current)) {
            mutate((d) => void settleImpacts(d as Anthology));
          }
          if (job.episode !== undefined) await afterEpisode(ctx, job, recheck);

          const a = ref.current;
          // 止めるのは、まとめて生成するときだけ(修正の採用の後に続ける、以降の話の確認などは止めない)
          if (job.task.kind === "all" && job.episode !== undefined && isAnthology(a) && a.stopOnIssues && n < jobs.length - 1 && hasOpenIssues(a.episodes[job.episode])) {
            endStage();
            pushLog(`${prefix}に「要確認」の指摘が残っているため、次の話へ進まずに停止しました。確認後に、もう一度生成を始めてください。`);
            break;
          }
        }
        endStage();
        pushLog(`終了  [合計 ${duration(Date.now() - taskStart)}]`);
        setRun((r) => ({ ...r, running: false, stream: "", stage: r.stage.endsWith("完了") ? "完了" : "" }));
      } catch (e) {
        const aborted = controller.signal.aborted;
        const message = e instanceof Error ? e.message : String(e);
        endStage();
        pushLog(`${aborted ? "中断しました(続きから再開できます)" : `エラー:${message}`}  [合計 ${duration(Date.now() - taskStart)}]`);
        setRun((r) => ({ ...r, running: false, stream: "", stage: "", error: aborted ? "" : message }));
      } finally {
        abort.current = null;
        await flush();
      }
    },
    [select, flush, mutate],
  );

  const start = useCallback((task: Task, episode?: number) => execute([{ task, episode }]), [execute]);

  const stop = useCallback(() => abort.current?.abort(), []);

  /** 開いていないドキュメントも書き換える(画像の生成中に別の物語を開いても、作った画像を元の物語に残すため) */
  const updateDoc = useCallback(
    async (id: string, mutator: (draft: Doc) => void) => {
      if (ref.current?.id === id) return mutate(mutator);
      const d = await loadStory(id);
      mutator(d);
      d.updatedAt = new Date().toISOString();
      await saveStory(d);
    },
    [mutate],
  );

  /** 画像の作業。本文の生成とは別に、画面を移動しても続ける */
  const startArt = useCallback(async (docId: string, itemId: string, work: (signal: AbortSignal, stage: (text: string) => void) => Promise<void>) => {
    if (artAbort.current) return;
    const controller = new AbortController();
    artAbort.current = controller;
    setArtJob({ docId, itemId, stage: "準備中", error: "" });
    try {
      await work(controller.signal, (stage) => setArtJob((j) => j && { ...j, stage }));
      setArtJob(null);
    } catch (e) {
      setArtJob(controller.signal.aborted ? null : { docId, itemId, stage: "", error: e instanceof Error ? e.message : String(e) });
    } finally {
      artAbort.current = null;
    }
  }, []);

  const stopArt = useCallback(() => artAbort.current?.abort(), []);

  useEffect(() => {
    const onHide = () => {
      if (ref.current) void saveStory(ref.current);
    };
    window.addEventListener("beforeunload", onHide);
    return () => window.removeEventListener("beforeunload", onHide);
  }, []);

  const art = { job: artJob, start: startArt, stop: stopArt, update: updateDoc };

  // ガチャ。ブラウザーで頼んで画面を閉じても続き、どちらの画面でも結果を見られるよう、話ごとにここで持つ
  const [gachaRuns, setGachaRuns] = useState<Record<string, GachaRun>>({});
  const gachaAborts = useRef(new Map<string, AbortController>());
  const patchGacha = (key: string, f: (g: GachaRun) => Partial<GachaRun>) =>
    setGachaRuns((all) => {
      const g = all[key] ?? NO_GACHA;
      return { ...all, [key]: { ...g, ...f(g) } };
    });

  /** forbidden は、禁止事項の入力そのまま */
  const pullGacha = useCallback(async (key: string, req: ConceptRequest, forbidden: string) => {
    if (gachaAborts.current.has(key)) return;
    if (artAbort.current && sameGpu()) {
      patchGacha(key, () => ({ error: "画像の作業中はガチャを引けません。画像の作業が終わってから引いてください。" }));
      return;
    }
    const controller = new AbortController();
    gachaAborts.current.set(key, controller);
    const mine = () => gachaAborts.current.get(key) === controller;
    patchGacha(key, () => ({ busy: true, error: "" }));
    try {
      const concept = await pullConcept(settingsRef.current, req, controller.signal);
      if (!concept.title || !concept.synopsis) throw new Error("うまく生成できませんでした。もう一度引いてください。");
      const pull: Pull = { concept, keywords: req.keywords, note: req.note, lines: req.lines ?? [], forbidden };
      if (mine()) patchGacha(key, (g) => ({ busy: false, pulls: [pull, ...g.pulls] }));
    } catch (e) {
      const error = controller.signal.aborted ? "" : e instanceof Error ? e.message : String(e);
      if (mine()) patchGacha(key, () => ({ busy: false, error }));
    } finally {
      if (mine()) gachaAborts.current.delete(key);
    }
  }, []);

  const stopGacha = useCallback((key: string) => gachaAborts.current.get(key)?.abort(), []);

  /** 引いた案を片付けて、pulls から始める(引いている最中のものは取りやめる) */
  const resetGacha = useCallback((keys: string[], pulls: Pull[]) => {
    for (const k of keys) {
      gachaAborts.current.get(k)?.abort();
      gachaAborts.current.delete(k);
    }
    setGachaRuns((all) => {
      const next = Object.fromEntries(Object.entries(all).filter(([k]) => !keys.includes(k)));
      if (pulls.length) for (const k of keys) next[k] = { ...NO_GACHA, pulls };
      return next;
    });
  }, []);

  // 連載の名前や登場人物の案など。ガチャと同じく、頼んだ画面を閉じても続くようにここで持つ
  const [assistRuns, setAssistRuns] = useState<Record<string, AssistRun>>({});
  const assistAborts = useRef(new Map<string, AbortController>());
  const startAssist = useCallback(
    async (key: string, task: AssistTask) => {
      if (assistAborts.current.has(key)) return;
      const set = (r: AssistRun) => setAssistRuns((all) => ({ ...all, [key]: r }));
      const keep = (r: Partial<AssistRun>) => setAssistRuns((all) => ({ ...all, [key]: { ...all[key], busy: false, error: "", ...r } }));
      if (artAbort.current && sameGpu()) return keep({ error: "画像の作業中は使えません。画像の作業が終わってから試してください。" });
      const controller = new AbortController();
      assistAborts.current.set(key, controller);
      keep({ busy: true });
      try {
        const r = await runAssist(settingsRef.current, task, controller.signal);
        if (r.docId && r.apply) await updateDoc(r.docId, (d) => isAnthology(d) && r.apply!(d));
        set({ busy: false, error: "", ...r.result });
      } catch (e) {
        keep({ error: controller.signal.aborted ? "" : e instanceof Error ? e.message : String(e) });
      } finally {
        assistAborts.current.delete(key);
      }
    },
    [updateDoc],
  );
  const stopAssist = useCallback((key: string) => assistAborts.current.get(key)?.abort(), []);
  const assist = { runs: assistRuns, start: startAssist, stop: stopAssist };

  const gacha = { runs: gachaRuns, pull: pullGacha, stop: stopGacha, reset: resetGacha };

  /** 画面への反映を待たない、最新の内容 */
  const current = useCallback(() => ref.current, []);

  return { doc, story: isAnthology(doc) ? null : doc, anthology: isAnthology(doc) ? doc : null, run, current, mutate, open, adopt, close, remove, start, execute, stop, flush, art, gacha, assist };
}

export type StoryManager = ReturnType<typeof useStoryManager>;
export type GachaControl = StoryManager["gacha"];
