// ComfyUI の定期メンテナンス(更新中は 503)と、一時的な切断への対応のテスト(npm test)
import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { COMFY_WAIT, ComfyMaintenance, connectError, detectComfy, generateImage, type ComfyModels } from "../src/lib/comfy.ts";

Object.assign(COMFY_WAIT, { offlineMs: 1500, stepMs: 100, minRetrySec: 0.3, pollMs: 50 });

/** 偽の ComfyUI。mode でメンテナンス中・止まっている・起動し直した を作る */
const fake = {
  mode: "ok" as "ok" | "maintenance" | "down" | "busy503",
  /** 作業を受けてから、この回数だけ記録を見られると終わる */
  polls: 3,
  /** 起動し直したら、送られた作業を忘れる */
  forget: false,
  jobs: new Map<string, number>(),
  paths: [] as string[],
  uploads: 0,
};
const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  fake.paths.push(`${req.method} ${url.pathname}`);
  if (fake.mode === "down") return req.socket.destroy();
  if (fake.mode === "maintenance") return res.writeHead(503, { "Content-Type": "application/json" }).end(JSON.stringify({ status: "maintenance", retry_after: 0.3 }));
  if (fake.mode === "busy503") return res.writeHead(503).end("busy");
  // /api を付けない呼び方は使わない
  if (!url.pathname.startsWith("/api/")) return res.writeHead(404).end();
  const path = url.pathname.slice(4);
  const json = (v: unknown) => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(v));
  if (path === "/system_stats") return json({ system: {}, devices: [] });
  if (path.startsWith("/object_info/")) {
    const files: Record<string, string[]> = { UNETLoader: ["moss_image_sft_int8_convrot.safetensors"], CLIPLoader: ["qwen3.5_9b_w4a8_gptq.safetensors"], VAELoader: ["flux2-vae_small.safetensors"] };
    const node = path.split("/")[2];
    const list = [files[node] ?? []];
    return json({ [node]: { input: { required: { unet_name: list, clip_name: list, vae_name: list, model_name: list, lora_name: list } } } });
  }
  if (path === "/upload/image") return req.resume().on("end", () => (fake.uploads++, json({ name: "ref.png" })));
  if (path === "/prompt") {
    const id = `job${fake.jobs.size + 1}`;
    fake.jobs.set(id, 0);
    return req.resume().on("end", () => json({ prompt_id: id }));
  }
  if (path === "/queue") return json({ queue_running: [...fake.jobs.keys()].map((id) => [0, id]), queue_pending: [] });
  if (path.startsWith("/history")) {
    const id = path.split("/")[2];
    if (!id) return json({});
    const n = fake.jobs.get(id);
    if (n === undefined) return json({});
    fake.jobs.set(id, n + 1);
    if (n + 1 < fake.polls) return json({});
    fake.jobs.delete(id);
    return json({ [id]: { status: { status_str: "success" }, outputs: { save: { images: [{ filename: "a.png", subfolder: "", type: "temp" }] } } } });
  }
  if (path === "/view") return res.writeHead(200, { "Content-Type": "image/png" }).end(Buffer.from([1, 2, 3]));
  if (path === "/free") return json({});
  res.writeHead(404).end();
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
after(() => server.close());
const s = { comfyUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
const models: ComfyModels = { engine: "moss", unet: "u", clip: "c", vae: "v" };
const req = { prompt: "p", width: 64, height: 64, seed: 1, references: [{ name: "r.png", bytes: new Uint8Array([1]) }] };
const reset = (mode: typeof fake.mode = "ok") => Object.assign(fake, { mode, polls: 3, forget: false, uploads: 0, paths: [] as string[] });
const after_ = (ms: number, f: () => void) => setTimeout(f, ms);

test("いつもどおりなら画像を受け取る。呼ぶのは /api 付きの所だけ", async () => {
  reset();
  const png = await generateImage(s, models, req, new AbortController().signal, () => undefined);
  assert.deepEqual([...png], [1, 2, 3]);
  assert.ok(fake.paths.every((p) => p.split(" ")[1].startsWith("/api/")), fake.paths.join());
});

test("メンテナンス中は待って、終わったら最初から送り直す", async () => {
  reset("maintenance");
  const said: string[] = [];
  after_(700, () => (fake.mode = "ok"));
  const png = await generateImage(s, models, req, new AbortController().signal, (t) => said.push(t));
  assert.equal(png.length, 3);
  assert.ok(said.some((t) => t.includes("メンテナンス中")));
  assert.equal(fake.uploads, 1, "参照する画像も、メンテナンスの後に送り直す");
});

test("生成の途中で切れても、戻ったら続きを待つ", async () => {
  reset();
  fake.polls = 8;
  const said: string[] = [];
  after_(150, () => (fake.mode = "down"));
  after_(600, () => (fake.mode = "ok"));
  const png = await generateImage(s, models, req, new AbortController().signal, (t) => said.push(t));
  assert.equal(png.length, 3);
  assert.ok(said.some((t) => t.includes("つながりません")));
});

test("起動し直して作業が消えていたら、待ち続けずに知らせる", async () => {
  reset();
  fake.polls = 50;
  after_(150, () => (fake.mode = "down"));
  after_(500, () => (fake.jobs.clear(), (fake.mode = "ok")));
  await assert.rejects(generateImage(s, models, req, new AbortController().signal, () => undefined), /起動し直した/);
});

test("ずっとつながらなければ、あきらめて知らせる", async () => {
  reset();
  fake.polls = 50;
  after_(150, () => (fake.mode = "down"));
  await assert.rejects(generateImage(s, models, req, new AbortController().signal, () => undefined), /接続が切れました/);
  fake.jobs.clear();
});

test("メンテナンスを待っている間も止められる", async () => {
  reset("maintenance");
  const ac = new AbortController();
  after_(200, () => ac.abort());
  const t = Date.now();
  await assert.rejects(generateImage(s, models, req, ac.signal, () => undefined), (e: Error) => e.name === "AbortError");
  assert.ok(Date.now() - t < 1000);
});

test("メンテナンスではない 503 は、待たずにエラーにする", async () => {
  reset("busy503");
  await assert.rejects(generateImage(s, models, { ...req, references: [] }, new AbortController().signal, () => undefined), /受け付けませんでした/);
});

test("接続の確認では、メンテナンス中と分かるように知らせる", async () => {
  reset("maintenance");
  const e = await detectComfy(s).catch((x: unknown) => x);
  assert.ok(e instanceof ComfyMaintenance);
  assert.match(connectError(e, s), /メンテナンス中.*自動で確かめ直します/);
  reset();
  assert.equal((await detectComfy(s)).unet, "moss_image_sft_int8_convrot.safetensors");
  reset("down");
  assert.match(connectError(await detectComfy(s).catch((x: unknown) => x), s), /接続できません/);
});

test("商用で使えない拡大モデルは使わない", async () => {
  reset();
  const files = (list: string[]) => (url: string) => url.includes("UpscaleModelLoader") ? list : null;
  const real = globalThis.fetch;
  for (const [list, want] of [
    [["4x-AnimeSharp.safetensors"], undefined],
    [["4x-AnimeSharp.safetensors", "RealESRGAN_x4plus_anime_6B.safetensors"], "RealESRGAN_x4plus_anime_6B.safetensors"],
    [["sub/RealESRGAN_x4plus.pth"], "sub/RealESRGAN_x4plus.pth"],
  ] as [string[], string | undefined][]) {
    globalThis.fetch = (async (u: string | URL | Request, init?: RequestInit) => {
      const hit = files(list)(String(u));
      return hit ? new Response(JSON.stringify({ UpscaleModelLoader: { input: { required: { model_name: [hit] } } } })) : real(u, init);
    }) as typeof fetch;
    try {
      assert.equal((await detectComfy(s)).upscale, want);
    } finally {
      globalThis.fetch = real;
    }
  }
});
