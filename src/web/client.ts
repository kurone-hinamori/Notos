import { useEffect, useMemo, useState } from "react";
import type { StoryManager } from "../hooks";
import { setBeforeRequest } from "../lib/platform";
import type { Doc, Settings } from "../types";
import { isAnthology } from "../types";
import type { Call, Shared, ToClient, ToHost } from "./protocol";
import { apply, diff, merge, same } from "./sync";

/** 文字の入力は、少し手が止まってからまとめて送る */
const SEND_MS = 400;
const RETRY_MS = 2000;
const OFFLINE = "PC の Notos につながっていません。PC で Notos が起動しているか確認してください。";

type Pending = { n: number; resolve: () => void; reject: (e: Error) => void };

/**
 * ブラウザー側の写し。変更はまず手元に反映して差分を PC に送り、PC から届いた内容と合わせる。
 * 送るのは1つずつ。切れている間の変更は手元に残し、つなぎ直したら送る。
 */
export class RemoteSession {
  /** PC から届いた最新の内容 */
  private server: Shared | null = null;
  /** 画面に出している内容(まだ送っていない変更を含む) */
  local: Shared | null = null;
  /** 送って返事を待っている内容 */
  private sending: Shared | null = null;
  private ws: WebSocket | null = null;
  private rev = -1;
  private n = 0;
  private pending = new Map<number, Pending>();
  private timer: number | undefined;
  private retry: number | undefined;
  private chain: Promise<unknown> = Promise.resolve();
  connected = false;
  /** 同じ所が PC でも変わっていて、こちらの変更を取り込めなかった */
  conflict = false;

  constructor(
    private url: string,
    private notify: () => void,
    private reload: () => void = () => location.reload(),
  ) {}

  start() {
    this.connect();
    const wake = () => {
      if (document.visibilityState === "hidden") void this.sync().catch(() => undefined);
      else if (!this.ws || this.ws.readyState > WebSocket.OPEN) this.connect();
    };
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("online", wake);
    return () => {
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("online", wake);
      this.stop();
    };
  }

  stop() {
    window.clearTimeout(this.retry);
    window.clearTimeout(this.timer);
    const ws = this.ws;
    this.ws = null;
    ws?.close();
  }

  connect() {
    window.clearTimeout(this.retry);
    const old = this.ws;
    this.ws = null;
    old?.close();
    const ws = new WebSocket(this.url);
    this.ws = ws;
    ws.onopen = () => this.raw({ t: "hello" });
    ws.onmessage = (e) => ws === this.ws && this.receive(JSON.parse(e.data as string) as ToClient);
    ws.onclose = () => {
      if (ws !== this.ws) return;
      this.lost();
      this.retry = window.setTimeout(() => this.connect(), RETRY_MS);
    };
  }

  private lost() {
    this.connected = false;
    this.rev = -1;
    for (const p of this.pending.values()) p.reject(new Error("PC の Notos との接続が切れました。つながってから、もう一度操作してください。"));
    this.pending.clear();
    this.notify();
  }

  private raw(m: ToHost) {
    this.ws?.send(JSON.stringify(m));
  }

  private receive(m: ToClient) {
    if (m.t === "again") {
      this.raw({ t: "hello" });
      return;
    }
    if (m.t === "full") {
      // PC の Notos が更新されていたら、画面のファイルも新しいものにする
      if (this.server && this.server.version !== m.state.version) {
        this.reload();
        return;
      }
      this.rev = m.rev;
      this.connected = true;
      this.take(m.state);
      this.schedule();
      return;
    }
    if (m.t === "patch") {
      if (this.rev < 0 || !this.server) return;
      const next = structuredClone(this.server);
      if (m.rev !== this.rev + 1 || apply(next, m.ops)) {
        // 抜けや食い違いがあれば、全体を受け取り直す
        this.rev = -1;
        this.raw({ t: "hello" });
        return;
      }
      this.rev = m.rev;
      this.take(next);
      return;
    }
    const p = this.pending.get(m.n);
    this.pending.delete(m.n);
    if (m.error) p?.reject(new Error(m.error));
    else p?.resolve();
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
      const doc =
        theirs.doc && mine.doc && theirs.doc.id === mine.doc.id && docs.length
          ? (merge(docs.map((d) => strip(d ?? null)), strip(mine.doc), theirs.doc, () => void (lost = true)) as Doc)
          : theirs.doc;
      const settings = merge(bases.map((b) => b.settings), mine.settings, theirs.settings, () => undefined) as Settings;
      // 変わっていない部分は同じ物を使い回し、入力欄などが作り直されないようにする
      this.local = { ...theirs, doc, settings };
      if (lost) this.conflict = true;
    }
    this.server = theirs;
    this.notify();
  }

  /** 手元の作品を変える。送るのは少し後 */
  mutate(mutator: (draft: Doc) => void) {
    if (!this.local?.doc) return;
    const doc = structuredClone(this.local.doc);
    mutator(doc);
    this.local = { ...this.local, doc };
    this.schedule();
    this.notify();
  }

  setSettings(settings: Settings) {
    if (!this.local) return;
    this.local = { ...this.local, settings };
    this.schedule();
    this.notify();
  }

  private schedule() {
    window.clearTimeout(this.timer);
    if (!this.unsent()) return;
    this.timer = window.setTimeout(() => void this.sync().catch(() => undefined), SEND_MS);
  }

  unsent() {
    return !!this.local && !!this.server && (!same(this.local.settings, this.server.settings) || !same(this.local.doc, this.server.doc));
  }

  private request(m: { t: "edit"; docId?: string; ops: ReturnType<typeof diff> } | { t: "call"; call: Call }): Promise<void> {
    if (!this.connected) return Promise.reject(new Error(OFFLINE));
    const n = ++this.n;
    return new Promise((resolve, reject) => {
      this.pending.set(n, { n, resolve, reject });
      this.raw({ ...m, n });
    });
  }

  /** 手元の変更をすべて PC に送り終える */
  sync(): Promise<void> {
    return this.enqueue(async () => {
      window.clearTimeout(this.timer);
      if (!this.connected && this.unsent()) throw new Error(OFFLINE);
      for (let i = 0; i < 5 && this.unsent() && this.local && this.server; i++) {
        const pick = (s: Shared) => ({ doc: s.doc, settings: s.settings });
        const target = this.local;
        const ops = diff(pick(this.server), pick(target));
        this.sending = target;
        // 途中で切れたときは、PC に届いたかどうか分からないので控えを残す(つなぎ直したときに、その後の入力を消さないため)
        await this.request({ t: "edit", docId: target.doc?.id, ops });
        this.sending = null;
        // PC が受け取らなかった変更(PC 専用の設定など)を、送り続けないようにする
        if (this.local === target && this.unsent()) {
          this.local = { ...this.server };
          this.notify();
        }
      }
    });
  }

  private enqueue<T>(f: () => Promise<T>): Promise<T> {
    const r = this.chain.then(f);
    this.chain = r.catch(() => undefined);
    return r;
  }

  /** 先に手元の変更を送ってから、PC に操作を頼む */
  async call(c: Call): Promise<void> {
    await this.sync();
    await this.enqueue(() => this.request({ t: "call", call: c }));
  }
}

const wsUrl = () => `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/ws`;

/** ブラウザーで開いたときの、作品・設定・生成の窓口(PC の useStoryManager と同じ形) */
export function useRemoteSession() {
  const [, tick] = useState(0);
  const [error, setError] = useState("");
  const session = useMemo(() => new RemoteSession(wsUrl(), () => tick((x) => x + 1)), []);
  useEffect(() => session.start(), [session]);
  useEffect(() => {
    // 画像の作業中に小説用のモデルを GPU に載せると、ComfyUI が止まることがある
    setBeforeRequest((method) => {
      if (method !== "GET" && session.local?.art && !session.local.art.error) throw new Error("PC で画像の作業をしている間は使えません。終わってから試してください。");
    });
  }, [session]);

  const s = session.local;
  const doc = s?.doc ?? null;
  const run = (p: Promise<void>) =>
    p.then(
      () => setError(""),
      (e: unknown) => setError(e instanceof Error ? e.message : String(e)),
    );
  const execute: StoryManager["execute"] = (jobs) => run(session.call({ m: "execute", jobs }));
  const mgr: StoryManager | null = s && {
    doc,
    story: isAnthology(doc) ? null : doc,
    anthology: isAnthology(doc) ? doc : null,
    run: s.run,
    current: () => session.local?.doc ?? null,
    mutate: (m) => session.mutate(m),
    open: (id) => session.call({ m: "open", id }),
    adopt: (d) => session.call({ m: "adopt", doc: d }),
    close: () => session.call({ m: "flush" }),
    remove: (id) => session.call({ m: "remove", id }),
    flush: () => session.call({ m: "flush" }),
    execute,
    start: (task, episode) => execute([{ task, episode }]),
    stop: () => void run(session.call({ m: "stop" })),
    gacha: {
      runs: s.gacha,
      pull: (key, req, forbidden) => run(session.call({ m: "gachaPull", key, req, forbidden })),
      stop: (key) => void run(session.call({ m: "gachaStop", key })),
      reset: (keys, pulls) => void run(session.call({ m: "gachaReset", keys, pulls })),
    },
    art: {
      job: s.art,
      start: async () => setError("画像の生成は、PC の Notos で行ってください。"),
      stop: () => void run(session.call({ m: "stopArt" })),
      update: async (id, m) => {
        if (session.local?.doc?.id === id) session.mutate(m);
      },
    },
  };
  return {
    ready: !!s,
    mgr,
    settings: s?.settings ?? null,
    setSettings: (x: Settings) => session.setSettings(x),
    version: s?.version ?? "",
    connected: session.connected,
    unsent: session.unsent(),
    conflict: session.conflict,
    error,
    dismiss: () => {
      session.conflict = false;
      setError("");
      tick((x) => x + 1);
    },
  };
}
