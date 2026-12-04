import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { StoryManager } from "../hooks";
import type { Settings } from "../types";
import { DEFAULT_WEB_PORT } from "../types";
import { PC_ONLY_SETTINGS, type Call, type Shared, type ToClient, type ToHost } from "./protocol";
import { apply, diff, validOps, type Op } from "./sync";

/** まとめて送る間隔。生成中の文章は次々に変わるので、少し待ってから差分だけを送る(外出先の通信量も抑える) */
const SEND_MS = 1000;
/** 切れている間の差分を残しておく量(文字数)。これを超えたら、つなぎ直したときに全体を送る */
const HISTORY = 1_500_000;
/** これより大きいものは縮めて送る */
const ZIP_OVER = 8_000;
/** 送り直しを見分けるために、行った操作の番号を覚えておく数 */
const REMEMBER = 500;

/** 縮めたものは「z」で始まる文字列にする */
export async function pack(text: string): Promise<string> {
  if (text.length < ZIP_OVER) return text;
  const bytes = new Uint8Array(await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer());
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `z${btoa(bin)}`;
}

/**
 * Web 版の親。作品を書き換えるのは常にこの画面だけにして、
 * ブラウザーには差分を送り、ブラウザーからの変更と操作はここで行う。
 * 戻り値は Web 版の状態(動いていなければ理由)。
 */
export function useWebHost(opts: { mgr: StoryManager; settings: Settings; setSettings: (s: Settings) => void; version: string; ready: boolean }): string {
  const [status, setStatus] = useState("");
  const latest = useRef(opts);
  latest.current = opts;
  const { mgr, settings, version, ready } = opts;
  const on = ready && !!settings.web;
  const port = settings.webPort ?? DEFAULT_WEB_PORT;
  const core = useRef<HostCore | null>(null);

  useEffect(() => {
    if (!on) {
      if (ready) void invoke("web_stop");
      setStatus("");
      return;
    }
    const c = new HostCore(() => latest.current);
    core.current = c;
    let alive = true;
    const offs = [
      listen<{ client: number; text: string }>("web-message", (e) => c.receive(e.payload.client, JSON.parse(e.payload.text) as ToHost)),
      listen<{ client: number }>("web-closed", (e) => c.closed(e.payload.client)),
    ];
    void Promise.all(offs)
      .then(() => invoke("web_start", { port }))
      .then(
        () => {
          if (alive) setStatus("ok");
          c.send(null, { t: "again" });
        },
        (e) => alive && setStatus(String(e)),
      );
    return () => {
      alive = false;
      core.current = null;
      c.dispose();
      for (const p of offs) void p.then((off) => off());
    };
  }, [on, port, ready]);

  useEffect(() => core.current?.changed(), [mgr.doc, mgr.run, mgr.art.job, mgr.gacha.runs, mgr.assist.runs, settings, version]);

  return status;
}

type Source = () => { mgr: StoryManager; settings: Settings; setSettings: (s: Settings) => void; version: string };

export class HostCore {
  private clients = new Set<number>();
  private rev = 0;
  /** この起動を表す番号(起動し直したら、前の差分の続きは送れない) */
  private session = crypto.randomUUID();
  private history: { rev: number; ops: Op[]; size: number }[] = [];
  private done = new Map<string, Promise<string | undefined>>();
  /** ブラウザーに送り終えた状態 */
  private sent: Shared | null = null;
  private timer: number | undefined;
  /** 送る順番を守るための列 */
  private queue: Promise<unknown> = Promise.resolve();
  /** 受け取った順に処理するための列 */
  private work: Promise<unknown> = Promise.resolve();
  /** 画面に反映される前の設定(続けて届いた変更を、古い設定に当てないため) */
  private pendingSettings: Settings | null = null;

  constructor(
    private source: Source,
    private post: (client: number | null, text: string) => Promise<unknown> = (client, text) => invoke("web_send", { client, text }),
  ) {}

  dispose() {
    window.clearTimeout(this.timer);
    this.clients.clear();
  }

  send(client: number | null, m: ToClient) {
    const text = JSON.stringify(m);
    this.queue = this.queue.then(async () => this.post(client, await pack(text))).catch(() => undefined);
  }

  changed() {
    const s = this.source().settings;
    if (this.pendingSettings === s) this.pendingSettings = null;
    if (!this.clients.size || this.timer !== undefined) return;
    this.timer = window.setTimeout(() => this.flush(), SEND_MS);
  }

  private state(): Shared {
    const { mgr, settings, version } = this.source();
    return { version, doc: mgr.current(), settings: this.pendingSettings ?? settings, run: mgr.run, art: mgr.art.job, gacha: mgr.gacha.runs, assist: mgr.assist.runs };
  }

  /** 前に送った後の変更を送る */
  private flush() {
    window.clearTimeout(this.timer);
    this.timer = undefined;
    const next = this.state();
    if (!this.sent) return;
    // 別の作品になったら、差分ではなく全体を送る
    const ops = this.sent.doc?.id === next.doc?.id ? diff(this.sent, next) : [...diff({ ...this.sent, doc: null }, { ...next, doc: null }), ...replaceDoc(this.sent, next)];
    this.sent = next;
    if (!ops.length) return;
    this.rev++;
    this.history.push({ rev: this.rev, ops, size: JSON.stringify(ops).length });
    for (let total = this.history.reduce((n, h) => n + h.size, 0); total > HISTORY && this.history.length; ) total -= this.history.shift()!.size;
    for (const c of this.clients) this.send(c, { t: "patch", rev: this.rev, ops });
  }

  closed(client: number) {
    this.clients.delete(client);
  }

  receive(client: number, m: ToHost) {
    this.work = this.work.then(() => this.handle(client, m)).catch(() => undefined);
  }

  private async handle(client: number, m: ToHost) {
    if (m.t === "hello") {
      // 中身は量が多いことがあるので、まず届いたことだけを返す
      this.send(client, { t: "pong" });
      this.flush();
      this.sent ??= this.state();
      this.clients.add(client);
      const missed = this.history.filter((h) => h.rev > (m.rev ?? -1));
      const known = m.session === this.session && m.rev !== undefined && m.rev <= this.rev && missed.length === this.rev - m.rev;
      if (known) this.send(client, { t: "resume", rev: this.rev, ops: missed.map((h) => h.ops) });
      else this.send(client, { t: "full", session: this.session, rev: this.rev, state: this.sent });
      return;
    }
    if (m.t === "ping") return this.send(client, { t: "pong" });
    let error: string | undefined;
    try {
      if (m.t === "edit") this.edit(m.docId, m.ops);
      else error = await this.once(m.id, m.call);
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    this.flush();
    this.send(client, { t: "done", n: m.n, error });
  }

  private edit(docId: string | undefined, ops: Extract<ToHost, { t: "edit" }>["ops"]) {
    if (!validOps(ops)) throw new Error("変更の形が正しくありません");
    const { mgr, settings, setSettings } = this.source();
    const docOps = ops.filter((o) => o.p[0] === "doc" && o.p.length > 1 && o.p[1] !== "id");
    if (docOps.length && docId && mgr.current()?.id === docId) mgr.mutate((doc) => void apply({ doc }, docOps));
    const setOps = ops.filter((o) => o.p[0] === "settings" && o.p.length > 1 && !PC_ONLY_SETTINGS.includes(String(o.p[1])));
    if (setOps.length) {
      const next = structuredClone(this.pendingSettings ?? settings);
      apply({ settings: next }, setOps);
      this.pendingSettings = next;
      setSettings(next);
    }
  }

  /** 送り直しで同じ操作が届いても、1回だけ行って同じ結果を返す */
  private once(id: string, c: Call): Promise<string | undefined> {
    let p = this.done.get(id);
    if (!p) {
      p = this.call(c).then(
        () => undefined,
        (e: unknown) => (e instanceof Error ? e.message : String(e)),
      );
      this.done.set(id, p);
      if (this.done.size > REMEMBER) this.done.delete(this.done.keys().next().value!);
    }
    return p;
  }

  private async call(c: Call) {
    const { mgr } = this.source();
    switch (c.m) {
      case "open":
        return mgr.open(c.id);
      case "adopt":
        return mgr.adopt(c.doc);
      case "remove":
        return mgr.remove(c.id);
      case "flush":
        return mgr.flush();
      case "execute":
        // 終わるまで待たない。進み具合は状態として送る
        void mgr.execute(c.jobs);
        return;
      case "stop":
        return mgr.stop();
      case "stopArt":
        return mgr.art.stop();
      case "gachaPull":
        // 終わるまで待たない。結果は状態として送る
        void mgr.gacha.pull(c.key, c.req, c.forbidden);
        return;
      case "gachaStop":
        return mgr.gacha.stop(c.key);
      case "gachaReset":
        return mgr.gacha.reset(c.keys, c.pulls);
      case "assistStart":
        void mgr.assist.start(c.key, c.task);
        return;
      case "assistStop":
        return mgr.assist.stop(c.key);
    }
  }
}

function replaceDoc(prev: Shared, next: Shared) {
  const [op] = diff({ doc: prev.doc }, { doc: null });
  return op ? [{ ...op, v: next.doc }] : diff({ doc: null }, { doc: next.doc });
}
