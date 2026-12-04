/** 端末(ブラウザー)に1つだけ残す入れ物 */
export interface Store<T> {
  load: () => Promise<T | null>;
  save: (value: T) => Promise<void>;
}

/** 作品は1MBほどになるので、localStorage ではなく IndexedDB に入れる */
export function idbStore<T>(name: string): Store<T> {
  const open = new Promise<IDBDatabase>((resolve, reject) => {
    const r = indexedDB.open(name, 1);
    r.onupgradeneeded = () => r.result.createObjectStore("kv");
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error ?? new Error("IndexedDB"));
  });
  open.catch(() => undefined);
  return {
    load: async () => {
      const db = await open;
      return new Promise((resolve, reject) => {
        const r = db.transaction("kv").objectStore("kv").get("state");
        r.onsuccess = () => resolve((r.result as T | undefined) ?? null);
        r.onerror = () => reject(r.error ?? new Error("IndexedDB"));
      });
    },
    save: async (value) => {
      const db = await open;
      return new Promise((resolve, reject) => {
        const t = db.transaction("kv", "readwrite");
        t.objectStore("kv").put(value, "state");
        t.oncomplete = () => resolve();
        t.onabort = t.onerror = () => reject(t.error ?? new Error("IndexedDB"));
      });
    },
  };
}
