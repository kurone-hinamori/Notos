import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { StoryManager } from "../hooks";
import type { Settings } from "../types";
import { DEFAULT_WEB_PORT } from "../types";
import { PC_ONLY_SETTINGS, type Call, type Shared, type ToClient, type ToHost } from "./protocol";
import { apply, diff, validOps } from "./sync";

/** まとめて送る間隔。生成中の文章は次々に変わるので、少し待ってから差分だけを送る */
const SEND_MS = 300;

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

  useEffect(() => core.current?.changed(), [mgr.doc, mgr.run, mgr.art.job, mgr.gacha.runs, settings, version]);

  return status;
}

type Source = () => { mgr: StoryManager; settings: Settings; setSettings: (s: Settings) => void; version: string };

export class HostCore {
  private clients = new Set<number>();
  private rev = 0;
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
    this.queue = this.queue.then(() => this.post(client, text)).catch(() => undefined);
  }

  changed() {
    const s = this.source().settings;
    if (this.pendingSettings === s) this.pendingSettings = null;
    if (!this.clients.size || this.timer !== undefined) return;
    this.timer = window.setTimeout(() => this.flush(), SEND_MS);
  }

  private state(): Shared {
    const { mgr, settings, version } = this.source();
    return { version, doc: mgr.current(), settings: this.pendingSettings ?? settings, run: mgr.run, art: mgr.art.job, gacha: mgr.gacha.runs };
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
      this.flush();
      this.sent ??= this.state();
      this.clients.add(client);
      this.send(client, { t: "full", rev: this.rev, state: this.sent });
      return;
    }
    let error: string | undefined;
    try {
      if (m.t === "edit") this.edit(m.docId, m.ops);
      else await this.call(m.call);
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
    }
  }
}

function replaceDoc(prev: Shared, next: Shared) {
  const [op] = diff({ doc: prev.doc }, { doc: null });
  return op ? [{ ...op, v: next.doc }] : diff({ doc: null }, { doc: next.doc });
}
