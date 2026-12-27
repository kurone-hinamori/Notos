//! Euros のライブラリを読む(書き換えない)。形は Euros の docs/character-format.md に合わせる。
//! 表紙・挿絵などは Euros で作り、Notos は作品(artworks)の画像を選んで本に入れる。

use std::{
    fs,
    path::{Path, PathBuf},
};

use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

use crate::valid_id;

/// Euros のライブラリの場所:Euros の設定の libraryDir が空でなければそこ、なければ %APPDATA%\Euros\library
pub fn library_dir_in(roaming: &Path) -> PathBuf {
    let settings = roaming.join("io.github.kurone-hinamori.euros").join("settings.json");
    let chosen = fs::read_to_string(settings)
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .and_then(|v| v.get("libraryDir").and_then(Value::as_str).map(str::trim).map(str::to_string))
        .filter(|d| !d.is_empty());
    chosen.map(PathBuf::from).unwrap_or_else(|| roaming.join("Euros").join("library"))
}

fn library_dir(app: &AppHandle) -> Result<PathBuf, String> {
    // 試験用:環境変数でライブラリを差し替える(本物の Euros のデータを使わずに試すため)
    if let Some(dir) = std::env::var_os("NOTOS_EUROS_LIBRARY").filter(|d| !d.is_empty()) {
        return Ok(PathBuf::from(dir));
    }
    Ok(library_dir_in(&app.path().data_dir().map_err(|e| e.to_string())?))
}

/// 作品の一覧(artwork.json の中身)。読めないもの・Euros のものでないもの・削除したものは飛ばす
pub fn artworks_in(library: &Path) -> Vec<Value> {
    let Ok(entries) = fs::read_dir(library.join("artworks")) else { return vec![] };
    let mut list: Vec<Value> = entries
        .flatten()
        .filter(|e| e.path().is_dir())
        .filter_map(|e| {
            let id = e.file_name().to_string_lossy().to_string();
            if !valid_id(&id) {
                return None;
            }
            let text = fs::read_to_string(e.path().join("artwork.json")).ok()?;
            let v: Value = serde_json::from_str(&text).ok()?;
            (v.get("app").and_then(Value::as_str) == Some("Euros") && v.get("id").and_then(Value::as_str) == Some(id.as_str())).then_some(v)
        })
        .collect();
    list.sort_by(|a, b| b["updatedAt"].as_str().unwrap_or("").cmp(a["updatedAt"].as_str().unwrap_or("")));
    list
}

/// 作品の画像のファイル。file は artwork.json の images[].file(作品のフォルダーの中の sheets/<id>.png)
pub fn artwork_image_path(library: &Path, artwork: &str, file: &str) -> Result<PathBuf, String> {
    if !valid_id(artwork) {
        return Err("invalid artwork id".into());
    }
    let name = file
        .strip_prefix("sheets/")
        .and_then(|n| n.strip_suffix(".png"))
        .filter(|n| valid_id(n))
        .ok_or("invalid image file")?;
    Ok(library.join("artworks").join(artwork).join("sheets").join(format!("{name}.png")))
}

#[tauri::command]
pub fn euros_artworks(app: AppHandle) -> Result<Value, String> {
    let library = library_dir(&app)?;
    Ok(json!({ "library": library.to_string_lossy(), "found": library.is_dir(), "artworks": artworks_in(&library) }))
}

#[tauri::command]
pub fn euros_artwork_image(app: AppHandle, artwork: String, file: String) -> Result<tauri::ipc::Response, String> {
    let path = artwork_image_path(&library_dir(&app)?, &artwork, &file)?;
    let bytes = fs::read(path).map_err(|e| format!("Euros の画像を読めませんでした:{e}"))?;
    Ok(tauri::ipc::Response::new(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("notos-euros-test-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn library_from_settings_or_default() {
        let roaming = temp("lib");
        assert_eq!(library_dir_in(&roaming), roaming.join("Euros").join("library"));
        let s = roaming.join("io.github.kurone-hinamori.euros");
        fs::create_dir_all(&s).unwrap();
        fs::write(s.join("settings.json"), r#"{"libraryDir":"  "}"#).unwrap();
        assert_eq!(library_dir_in(&roaming), roaming.join("Euros").join("library"));
        fs::write(s.join("settings.json"), r#"{"libraryDir":"D:\\EurosLib"}"#).unwrap();
        assert_eq!(library_dir_in(&roaming), PathBuf::from("D:\\EurosLib"));
        let _ = fs::remove_dir_all(&roaming);
    }

    #[test]
    fn lists_only_valid_artworks() {
        let lib = temp("art");
        let put = |dir: &str, body: &str| {
            let d = lib.join("artworks").join(dir);
            fs::create_dir_all(&d).unwrap();
            fs::write(d.join("artwork.json"), body).unwrap();
        };
        put("a1", r#"{"app":"Euros","id":"a1","updatedAt":"2026-12-01"}"#);
        put("a2", r#"{"app":"Euros","id":"a2","updatedAt":"2026-12-02"}"#);
        put("other", r#"{"app":"Other","id":"other"}"#);
        put("mismatch", r#"{"app":"Euros","id":"zz"}"#);
        put("broken", "{");
        put(".trash", r#"{"app":"Euros","id":".trash"}"#);
        let ids: Vec<_> = artworks_in(&lib).iter().map(|v| v["id"].as_str().unwrap().to_string()).collect();
        assert_eq!(ids, ["a2", "a1"]);
        let _ = fs::remove_dir_all(&lib);
    }

    #[test]
    fn image_path_stays_inside() {
        let lib = Path::new("L");
        assert!(artwork_image_path(lib, "a1", "sheets/i1.png").unwrap().ends_with("artworks/a1/sheets/i1.png"));
        assert!(artwork_image_path(lib, "a1", "sheets/../x.png").is_err());
        assert!(artwork_image_path(lib, "a1", "../sheets/i1.png").is_err());
        assert!(artwork_image_path(lib, "..", "sheets/i1.png").is_err());
        assert!(artwork_image_path(lib, "a1", "sheets/i1.jpg").is_err());
    }
}
