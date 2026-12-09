// node の読み込みの差し替え(setup.mjs から登録する)
const TAURI = new URL("./tauri.mjs", import.meta.url).href;

export async function resolve(specifier, context, next) {
  if (specifier.startsWith("@tauri-apps/")) return { url: TAURI, shortCircuit: true };
  const relative = specifier.startsWith("./") || specifier.startsWith("../");
  if (relative && !/\.[cm]?[jt]sx?$/.test(specifier) && context.parentURL?.endsWith(".ts")) {
    try {
      return await next(`${specifier}.ts`, context);
    } catch {
      // .ts がなければ、そのまま読む
    }
  }
  return next(specifier, context);
}
