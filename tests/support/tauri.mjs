// Tauri のプラグインの代わり(テストでは使わないものは何もしない)
export const fetch = (...args) => globalThis.fetch(...args);
export const save = async () => null;
export const writeFile = async () => undefined;
export const invoke = async () => undefined;
