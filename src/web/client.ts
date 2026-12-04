import { useEffect, useMemo, useState } from "react";
import type { StoryManager } from "../hooks";
import type { Doc, Settings } from "../types";
import { isAnthology } from "../types";
import { BACKGROUND, type Call, type Shared, type ToClient, type ToHost } from "./protocol";
import { apply, diff, merge, same, type Op } from "./sync";
import type { Store } from "./store";

/** 文字の入力は、少し手が止まってからまとめて送る */
const SEND_MS = 600;
/** つなぎ直すまでの間隔(だんだん長くする) */
const RETRY_MS = [1000, 2000, 4000, 8000];
/** 結果を待つ操作(作品を開くなど)を、あきらめるまで */
const GIVE_UP_MS = 45_000;
/** 預かった操作は、これより古くなったら送らない(忘れたころに書き直しが始まらないように) */
const STALE_MS = 30 * 60_000;
const OFFLINE = "PC とつながっていません。つながってから、もう一度操作してください。";

class Lost extends Error {}

interface Queued {
  id: string;
  call: Call;
  at: number;
}

/** 閉じても、次に開いたときに続きから使えるように、端末に残すもの */
export interface Saved {
  schema: 2;
  session: string;
  held: boolean;
  rev: number;
  server: Shared;
  local: Shared;
  sending: Shared | null;
  queue: Queued[];
}

export async function unpack(data: string): Promise<string> {
  if (!data.startsWith("z")) return data;
  const bytes = Uint8Array.from(atob(data.slice(1)), (c) => c.charCodeAt(0));
  return new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))).text();
}

interface Options {
  url: string;
  /** この画面のファイルのバージョン */
  version: string;
  notify: () => void;
  store: Store<Saved>;
  /** 新しい画面に替える */
  reload: (version: string) => void;
}

/**
 * ブラウザー側の写し。通信が不安定でも使えるように、
 * - 読むもの・入力したもの・頼んだ操作は、まず手元に置く(端末にも保存する)
 * - つながったら、入力したもの、頼んだ操作の順に1つずつ送る。届いたか分からなければ送り直し、PC 側で1回だけ行う
 * - つなぎ直したときは、前の続きの差分だけを受け取る
 */
export class RemoteSession {
  /** PC から届いた最新の内容 */
  private server: Shared | null = null;
  /** 画面に出している内容(まだ送っていない変更を含む) */
  local: Shared | null = null;
  /** 送って返事を待っている内容 */
  private sending: Shared | null = null;
  private session = "";
  private rev = -1;
  /**
   * PC の Notos が起動し直して、まだ作品を開いていない。読んでいた作品を手元に残し、PC で開き直してもらう
   * (この間、server.doc は起動し直す前の内容)
   */
  private held = false;
  queue: Queued[] = [];
  private waiters = new Map<string, { resolve: () => void; reject: (e: Error) => void }>();

  private ws: WebSocket | null = null;
  private n = 0;
  private pending = new Map<number, { resolve: () => void; reject: (e: Error) => void }>();
  private inbox: Promise<unknown> = Promise.resolve();
  private pumping = false;
  private typing: number | undefined;
  private retry: number | undefined;
  private beat: number | undefined;
  private saving: number | undefined;
  private tries = 0;
  private heard = 0;
  private asked = 0;
  /** つないでから、PC の返事が1つでも届いた */
  private greeted = false;
  connected = false;
  /** 同じ所が PC でも変わっていて、こちらの変更を取り込めなかった */
  conflict = false;
  error = "";

  constructor(private o: Options) {}

  async start() {
    const saved = await this.o.store.load().catch(() => null);
    if (saved?.schema === 2) {
      ({ held: this.held, session: this.session, rev: this.rev, server: this.server, local: this.local, sending: this.sending, queue: this.queue } = saved);
      this.o.notify();
    }
    this.connect();
    this.beat = window.setInterval(() => this.check(), 4000);
  }

  stop() {
    window.clearTimeout(this.retry);
    window.clearTimeout(this.typing);
    window.clearInterval(this.beat);
    const ws = this.ws;
    this.ws = null;
    ws?.close();
  }

  // ---------------------------------------------------------------- 通信

  connect() {
    window.clearTimeout(this.retry);
    const old = this.ws;
    this.ws = null;
    if (old) this.lost();
    old?.close();
    const ws = new WebSocket(this.o.url);
    this.ws = ws;
    this.heard = this.asked = Date.now();
    this.greeted = false;
    ws.onopen = () => ws === this.ws && this.hello();
    ws.onmessage = (e) => {
      if (ws !== this.ws) return;
      this.heard = Date.now();
      this.greeted = true;
      const data = e.data as string;
      // 縮めてあるものを戻す間に、後から届いたものが先にならないようにする
      this.inbox = this.inbox
        .then(async () => {
          const m = JSON.parse(await unpack(data)) as ToClient;
          if (ws === this.ws) this.receive(m);
        })
        .catch(() => ws === this.ws && this.connect());
    };
    ws.onclose = () => {
      if (ws !== this.ws) return;
      this.ws = null;
      this.lost();
      this.retry = window.setTimeout(() => this.connect(), RETRY_MS[Math.min(this.tries++, RETRY_MS.length - 1)]);
    };
  }

  private hello() {
    this.raw(this.rev >= 0 ? { t: "hello", session: this.session, rev: this.rev } : { t: "hello" });
  }

  private raw(m: ToHost) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m));
  }

  private lost() {
    const was = this.connected;
    this.connected = false;
    const waiting = [...this.pending.values()];
    this.pending.clear();
    for (const p of waiting) p.reject(new Lost());
    if (was) this.o.notify();
  }

  /** トンネルなどで、切れたことに気付かないまま止まるのを防ぐ */
  private check() {
    if (document.visibilityState === "hidden" || !this.ws) return;
    const quiet = Date.now() - this.heard;
    // 最初の受け取りは量が多く、遅い通信では時間がかかる
    if (quiet > (this.connected ? 45_000 : this.greeted ? 150_000 : 12_000)) return this.connect();
    if (this.connected && quiet > 12_000 && Date.now() - this.asked > 10_000) {
      this.asked = Date.now();
      this.raw({ t: "ping" });
    }
  }

  /** 画面に戻ったときは、待たずに確かめる */
  wake() {
    if (!this.ws) return this.connect();
    if (!this.connected) return;
    const ws = this.ws;
    const at = Date.now();
    this.raw({ t: "ping" });
    window.setTimeout(() => ws === this.ws && this.heard < at && this.connect(), 5000);
  }

  private receive(m: ToClient) {
    if (m.t === "pong") return;
    if (m.t === "again") return this.hello();
    if (m.t === "full") {
      const restarted = this.session !== m.session;
      this.held = !m.state.doc && !!this.local?.doc && !!this.server?.doc && (restarted || this.held);
      this.session = m.session;
      this.rev = m.rev;
      this.take(this.held ? { ...m.state, doc: this.server!.doc } : m.state);
      this.ready();
    } else if (m.t === "resume") {
      if (!this.follow(m.ops, m.rev)) return;
      this.ready();
    } else if (m.t === "patch") {
      if (!this.connected || m.rev <= this.rev) return;
      if (m.rev !== this.rev + 1) return this.restart();
      this.follow([m.ops], m.rev);
    } else if (m.t === "done") {
      const p = this.pending.get(m.n);
      this.pending.delete(m.n);
      if (m.error) p?.reject(new Error(m.error));
      else p?.resolve();
    }
  }

  private ready() {
    this.connected = true;
    this.tries = 0;
    this.o.notify();
    if (this.local && this.server && this.server.version !== this.o.version) {
      const version = this.server.version;
      void this.save().then(() => this.o.reload(version));
    }
    void this.pump();
  }

  /** 届いた差分を順に当てる。食い違ったら全体を受け取り直す */
  private follow(list: Op[][], rev: number): boolean {
    if (!this.server) return this.restart(), false;
    const next = structuredClone(this.server);
    if (this.held) next.doc = null;
    if (list.some((ops) => ops.length && apply(next, ops))) return this.restart(), false;
    this.rev = rev;
    if (next.doc) this.held = false;
    if (this.held) next.doc = this.server.doc;
    if (list.length) this.take(next);
    return true;
  }

  private restart() {
    this.connected = false;
    this.rev = -1;
    this.hello();
  }

  /** 届いた内容を、手元の変更を残して取り込む */
  private take(theirs: Shared) {
    const base = this.server;
    const mine = this.local;
    if (!base || !mine) {
      this.local = theirs;
    } else {
      const bases = [base, ...(this.sending ? [this.sending] : [])];
      // 手元の作品を開いた後の内容だけを比べる(base が別の作品なら、比べるものがない)
      const docs = base.doc?.id === mine.doc?.id ? bases.map((b) => b.doc).filter((d) => d?.id === mine.doc?.id) : [];
      let lost = false;
      const strip = (d: Doc | null) => d && { ...d, updatedAt: theirs.doc?.updatedAt ?? "" };
      const both = theirs.doc && mine.doc && theirs.doc.id === mine.doc.id && docs.length;
      const doc = both ? (merge(docs.map((d) => strip(d ?? null)), strip(mine.doc), theirs.doc, () => void (lost = true)) as Doc) : theirs.doc;
      const settings = merge(bases.map((b) => b.settings), mine.settings, theirs.settings, () => undefined) as Settings;
      // PC で別の作品が開かれた。手元の作品に送っていない変更があれば、失われたことを知らせる
      if (!both && mine.doc && base.doc && !same(mine.doc, base.doc)) lost = true;
      this.local = { ...theirs, doc, settings };
      if (lost) this.conflict = true;
    }
    this.server = theirs;
    this.keep();
    this.o.notify();
  }

  // ---------------------------------------------------------------- 手元の変更と操作

  /** 手元の作品を変える。送るのは少し後 */
  mutate(mutator: (draft: Doc) => void) {
    if (!this.local?.doc) return;
    const doc = structuredClone(this.local.doc);
    mutator(doc);
    this.changed({ ...this.local, doc });
  }

  setSettings(settings: Settings) {
    if (this.local) this.changed({ ...this.local, settings });
  }

  private changed(next: Shared) {
    this.local = next;
    window.clearTimeout(this.typing);
    this.typing = window.setTimeout(() => void this.pump(), SEND_MS);
    this.keep();
    this.o.notify();
  }

  unsent() {
    return !!this.local && !!this.server && (!same(this.local.settings, this.server.settings) || !same(this.local.doc, this.server.doc));
  }

  /** PC に操作を頼む。結果を待たない操作は、切れていても預かる */
  call(call: Call): Promise<void> {
    const background = BACKGROUND.includes(call.m);
    if (!background && !this.connected) return Promise.reject(new Error(OFFLINE));
    const item: Queued = { id: crypto.randomUUID(), call, at: Date.now() };
    this.queue = [...this.queue, item];
    this.keep();
    this.o.notify();
    const result = background
      ? Promise.resolve()
      : new Promise<void>((resolve, reject) => {
          this.waiters.set(item.id, { resolve, reject });
          window.setTimeout(() => this.settle(item.id, new Error("通信が不安定で、操作が終わりませんでした。もう一度操作してください。")), GIVE_UP_MS);
        });
    void this.pump();
    return result;
  }

  /** 預かっている操作を取りやめる(もう PC に届いているものは止まらない) */
  cancelQueued() {
    this.queue = this.queue.filter((q) => this.waiters.has(q.id));
    this.keep();
    this.o.notify();
  }

  private settle(id: string, error?: Error) {
    const before = this.queue.length;
    this.queue = this.queue.filter((q) => q.id !== id);
    const w = this.waiters.get(id);
    this.waiters.delete(id);
    if (w) error ? w.reject(error) : w.resolve();
    else if (error && before !== this.queue.length) this.error = error.message;
    if (before !== this.queue.length) {
      this.keep();
      this.o.notify();
    }
  }

  private request(m: { t: "edit"; docId?: string; ops: Op[] } | { t: "call"; id: string; call: Call }): Promise<void> {
    const n = ++this.n;
    return new Promise((resolve, reject) => {
      this.pending.set(n, { resolve, reject });
      this.raw({ ...m, n });
    });
  }

  /** 入力したものを送り終えてから、頼んだ操作を順に送る。切れたら、つながったときに続きから */
  private async pump() {
    if (this.pumping) return;
    this.pumping = true;
    try {
      for (let edits = 0; this.connected && this.local && this.server; ) {
        if (this.held && this.server.doc) {
          try {
            await this.request({ t: "call", id: crypto.randomUUID(), call: { m: "open", id: this.server.doc.id } });
          } catch (e) {
            if (e instanceof Lost) throw e;
            // PC で削除されたなどで開けない
            this.error = e instanceof Error ? e.message : String(e);
          }
          if (this.held) {
            this.held = false;
            this.take({ ...this.server, doc: null });
          }
          continue;
        }
        if (this.unsent() && edits < 20) {
          edits++;
          const target = this.local;
          const pick = (s: Shared) => ({ doc: s.doc, settings: s.settings });
          const ops = diff(pick(this.server), pick(target));
          // 途中で切れたときは、PC に届いたかどうか分からないので控えを残す(つなぎ直したときに、その後の入力を消さないため)
          this.sending = target;
          await this.request({ t: "edit", docId: target.doc?.id, ops });
          this.sending = null;
          // PC が受け取らなかった変更(PC 専用の設定など)を、送り続けないようにする
          if (this.local === target && this.unsent()) this.local = { ...this.server };
          this.keep();
          this.o.notify();
          continue;
        }
        const item = this.queue[0];
        if (!item) break;
        edits = 0;
        if (Date.now() - item.at > STALE_MS) {
          this.settle(item.id, new Error("時間がたったため、切れている間に頼んだ操作は取りやめました。必要なら、もう一度操作してください。"));
          continue;
        }
        try {
          await this.request({ t: "call", id: item.id, call: item.call });
          this.settle(item.id);
        } catch (e) {
          if (e instanceof Lost) throw e;
          this.settle(item.id, e as Error);
        }
      }
    } catch (e) {
      if (!(e instanceof Lost)) this.error = e instanceof Error ? e.message : String(e);
    } finally {
      this.pumping = false;
      // 送っている間につなぎ直していたら、続きを送る
      if (this.connected && (this.queue.length || (this.sending && this.unsent()))) window.setTimeout(() => void this.pump(), 50);
    }
  }

  // ---------------------------------------------------------------- 端末への保存

  private keep() {
    if (this.saving === undefined) this.saving = window.setTimeout(() => void this.save(), 800);
  }

  /** 画面を閉じられる前などに、すぐ保存する */
  async save() {
    window.clearTimeout(this.saving);
    this.saving = undefined;
    const { session, held, rev, server, local, sending } = this;
    if (!server || !local) return;
    // 結果を待っている操作は、開き直した後に行うと驚くので残さない
    const queue = this.queue.filter((q) => !this.waiters.has(q.id));
    await this.o.store.save({ schema: 2, session, held, rev, server, local, sending, queue }).catch(() => undefined);
  }
}

const wsUrl = () => `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/ws`;

/** 新しい版の画面に替える。替わらないときに繰り返さないよう、同じ版では1回だけ */
function reloadOnce(version: string) {
  try {
    if (sessionStorage.getItem("notos.reloaded") === version) return;
    sessionStorage.setItem("notos.reloaded", version);
  } catch {
    return;
  }
  location.reload();
}

/** ブラウザーで開いたときの、作品・設定・生成の窓口(PC の useStoryManager と同じ形) */
export function useRemoteSession(store: Store<Saved>) {
  const [, tick] = useState(0);
  const session = useMemo(() => new RemoteSession({ url: wsUrl(), version: __APP_VERSION__, notify: () => tick((x) => x + 1), store, reload: reloadOnce }), [store]);
  useEffect(() => {
    void session.start();
    const visible = () => (document.visibilityState === "hidden" ? void session.save() : session.wake());
    const online = () => session.wake();
    const hide = () => void session.save();
    document.addEventListener("visibilitychange", visible);
    window.addEventListener("online", online);
    window.addEventListener("pagehide", hide);
    return () => {
      document.removeEventListener("visibilitychange", visible);
      window.removeEventListener("online", online);
      window.removeEventListener("pagehide", hide);
      session.stop();
    };
  }, [session]);

  const s = session.local;
  const doc = s?.doc ?? null;
  const ask = (c: Call) => void session.call(c);
  const execute: StoryManager["execute"] = (jobs) => session.call({ m: "execute", jobs });
  const mgr: StoryManager | null = s && {
    doc,
    story: isAnthology(doc) ? null : doc,
    anthology: isAnthology(doc) ? doc : null,
    run: s.run,
    current: () => session.local?.doc ?? null,
    mutate: (m) => session.mutate(m),
    // 手元にある作品なら、切れていても開ける
    open: async (id) => {
      if (session.local?.doc?.id !== id) await session.call({ m: "open", id });
    },
    adopt: (d) => session.call({ m: "adopt", doc: d }),
    // 保存は PC が行うので、待たずに画面を移る
    close: async () => undefined,
    remove: (id) => session.call({ m: "remove", id }),
    flush: () => session.call({ m: "flush" }),
    execute,
    start: (task, episode) => execute([{ task, episode }]),
    stop: () => ask({ m: "stop" }),
    gacha: {
      runs: s.gacha ?? {},
      pull: (key, req, forbidden) => session.call({ m: "gachaPull", key, req, forbidden }),
      stop: (key) => ask({ m: "gachaStop", key }),
      reset: (keys, pulls) => ask({ m: "gachaReset", keys, pulls }),
    },
    assist: {
      runs: s.assist ?? {},
      start: (key, task) => session.call({ m: "assistStart", key, task }),
      stop: (key) => ask({ m: "assistStop", key }),
    },
    art: {
      job: s.art,
      start: async () => undefined,
      stop: () => ask({ m: "stopArt" }),
      update: async (id, m) => {
        if (session.local?.doc?.id === id) session.mutate(m);
      },
    },
  };
  return {
    mgr,
    settings: s?.settings ?? null,
    setSettings: (x: Settings) => session.setSettings(x),
    version: s?.version ?? "",
    connected: session.connected,
    unsent: session.unsent(),
    /** 預かっている操作の数 */
    queued: session.connected ? 0 : session.queue.length,
    cancelQueued: () => session.cancelQueued(),
    conflict: session.conflict,
    error: session.error,
    dismiss: () => {
      session.conflict = false;
      session.error = "";
      tick((x) => x + 1);
    },
  };
}
