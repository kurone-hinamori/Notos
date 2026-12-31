// Tauri のプラグインの代わり(テストでは使わないものは何もしない)
export const fetch = (...args) => globalThis.fetch(...args);
// 保存を試すテストは globalThis.tauriSave・tauriWriteFile を差し替える
export const save = async (...args) => globalThis.tauriSave?.(...args) ?? null;
export const writeFile = async (...args) => globalThis.tauriWriteFile?.(...args);
export const invoke = async () => undefined;
