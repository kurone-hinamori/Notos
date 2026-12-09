// テストの準備(npm test で読み込む)。
// - src の拡張子なしの import(./text など)を .ts として読めるようにする
// - Tauri のプラグインを、node で読み込める代わりのものにする(モデルの呼び出しは globalThis.fetch をテストで差し替える)
import { register } from "node:module";

globalThis.window ??= { __TAURI_INTERNALS__: {} };
register("./resolve.mjs", import.meta.url);
