// Kiba MCP Installer
//
// Detecta Claude Desktop, Cursor y Claude Code en el equipo y conecta Kiba en
// cada uno:
//
// - Cursor y Claude Code: escribe la entrada `mcpServers.kiba` con la dirección
//   del conector remoto. Hace una copia del archivo antes de tocarlo.
// - Claude Desktop: abre la extensión `kiba.mcpb` que va dentro del instalador.
//   Claude Desktop la instala con el Node que trae incluido.
//
// Ningún cliente necesita Node.js en el equipo.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use tauri::{path::BaseDirectory, AppHandle, Manager};

// ─── Clientes ─────────────────────────────────────────────────

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct McpClient {
    pub id: String,              // "claude-desktop" | "cursor" | "claude-code"
    pub name: String,            // nombre para mostrar
    pub config_path: String,     // archivo de configuración, o carpeta de datos de Claude Desktop
    pub method: String,          // "config" (entrada en un archivo) | "extension" (Claude Desktop)
    pub exists: bool,            // ¿está instalado el cliente?
    pub already_installed: bool, // ¿tiene ya alguna versión de Kiba?
    pub up_to_date: bool,        // ¿la que tiene es la que instalaría este instalador?
}

fn home() -> Option<PathBuf> {
    dirs::home_dir()
}

fn cursor_config_path() -> Option<PathBuf> {
    home().map(|p| p.join(".cursor").join("mcp.json"))
}

fn claude_code_config_path() -> Option<PathBuf> {
    home().map(|p| p.join(".claude.json"))
}

/// Conector remoto de Kiba (MCP por HTTP con OAuth). Claude Code y Cursor se
/// conectan directo a esta dirección: no necesitan Node ni ningún programa local,
/// y el propio cliente hace el inicio de sesión la primera vez.
const REMOTE_MCP_URL: &str = "https://api.kiba.tools/mcp";

/// Entrada `mcpServers.kiba` de los clientes que se configuran por archivo.
fn mcp_block_for(client_id: &str) -> Value {
    match client_id {
        // Claude Code: servidor HTTP remoto (`claude mcp add --transport http`).
        "claude-code" => json!({ "type": "http", "url": REMOTE_MCP_URL }),
        // Cursor: una entrada con `url` es un servidor remoto.
        _ => json!({ "url": REMOTE_MCP_URL }),
    }
}

/// Entrada `kiba` actual de un archivo de configuración, si la hay.
fn kiba_entry(path: &Path) -> Option<Value> {
    fs::read_to_string(path)
        .ok()
        .and_then(|content| serde_json::from_str::<Value>(&content).ok())
        .and_then(|v| v.get("mcpServers").and_then(|m| m.get("kiba")).cloned())
}

/// ¿Está instalado el cliente? Cursor crea `~/.cursor` al abrirse por primera vez.
/// El archivo de Claude Code está en la carpeta del usuario, que siempre existe:
/// cuenta si ya existe ese archivo, su carpeta `~/.claude` o el comando `claude`.
fn client_installed(id: &str, config: &Path) -> bool {
    match id {
        "claude-code" => {
            config.exists()
                || config.parent().map(|h| h.join(".claude").is_dir()).unwrap_or(false)
                || which::which("claude").is_ok()
        }
        _ => config.parent().map(|p| p.is_dir()).unwrap_or(false),
    }
}

fn detect_config_client(id: &str, name: &str, path: PathBuf) -> McpClient {
    let installed = client_installed(id, &path);
    let current = kiba_entry(&path);
    McpClient {
        id: id.to_string(),
        name: name.to_string(),
        config_path: path.to_string_lossy().to_string(),
        method: "config".to_string(),
        exists: installed,
        already_installed: current.is_some(),
        up_to_date: current.as_ref() == Some(&mcp_block_for(id)),
    }
}

// ─── Claude Desktop: extensión .mcpb ──────────────────────────

/// Nombre de la extensión en su manifest (`packages/mcp-server/scripts/build-mcpb.mjs`).
const EXTENSION_NAME: &str = "kiba";

/// Archivo de la extensión dentro de los recursos del instalador (`tauri.conf.json`).
const EXTENSION_RESOURCE: &str = "kiba.mcpb";

/// Versión de kiba-mcp que lleva la extensión empaquetada en este instalador.
fn bundled_extension_version() -> String {
    serde_json::from_str::<Value>(include_str!("../../../mcp-server/package.json"))
        .ok()
        .and_then(|p| p.get("version").and_then(|v| v.as_str()).map(str::to_string))
        .unwrap_or_default()
}

/// Carpetas de datos de Claude Desktop que existen en este equipo. Ahí están su
/// archivo de configuración y el registro de extensiones instaladas.
fn claude_desktop_data_dirs() -> Vec<PathBuf> {
    let mut candidates: Vec<PathBuf> = vec![];
    #[cfg(target_os = "windows")]
    {
        // Instalación clásica.
        if let Some(roaming) = dirs::config_dir() {
            candidates.push(roaming.join("Claude"));
        }
        if let Some(local) = dirs::data_local_dir() {
            // Versión de la Microsoft Store: una carpeta por instalación.
            if let Ok(entries) = fs::read_dir(local.join("Claude-Data")) {
                for e in entries.flatten() {
                    if e.file_name().to_string_lossy().starts_with("claude_") {
                        candidates.push(e.path());
                    }
                }
            }
            // Versiones de la Store que guardan en la carpeta virtual del paquete.
            if let Ok(entries) = fs::read_dir(local.join("Packages")) {
                for e in entries.flatten() {
                    if e.file_name().to_string_lossy().starts_with("Claude_") {
                        candidates.push(e.path().join("LocalCache").join("Roaming").join("Claude"));
                    }
                }
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Some(h) = home() {
            candidates.push(h.join("Library").join("Application Support").join("Claude"));
        }
    }
    #[cfg(target_os = "linux")]
    {
        // `$XDG_CONFIG_HOME/Claude`, por defecto `~/.config/Claude` (la ruta de
        // `claude_desktop_config.json` en Linux según la documentación de MCP).
        if let Some(config) = dirs::config_dir() {
            candidates.push(config.join("Claude"));
        }
    }
    candidates.into_iter().filter(|p| p.is_dir()).collect()
}

/// Cómo se le pasa un archivo a Claude Desktop. Cada sistema usa solo sus variantes.
#[allow(dead_code)]
enum DesktopLauncher {
    /// Programa que recibe la ruta como argumento (alias de la Microsoft Store).
    Exe(PathBuf),
    /// Abrir con la aplicación asociada a `.mcpb` (instalación clásica de Windows).
    Association,
    /// `open -a <app> <archivo>` (macOS).
    MacApp(PathBuf),
}

fn claude_desktop_launcher() -> Option<DesktopLauncher> {
    #[cfg(target_os = "windows")]
    {
        let local = dirs::data_local_dir()?;
        let store_alias = local.join("Microsoft").join("WindowsApps").join("claude-desktop.exe");
        if store_alias.exists() {
            return Some(DesktopLauncher::Exe(store_alias));
        }
        if local.join("AnthropicClaude").join("claude.exe").exists() {
            return Some(DesktopLauncher::Association);
        }
        None
    }
    #[cfg(target_os = "macos")]
    {
        let mut apps = vec![PathBuf::from("/Applications/Claude.app")];
        if let Some(h) = home() {
            apps.push(h.join("Applications").join("Claude.app"));
        }
        apps.into_iter().find(|a| a.exists()).map(DesktopLauncher::MacApp)
    }
    #[cfg(target_os = "linux")]
    {
        // Claude Desktop para Linux (beta, Ubuntu 22.04+ y Debian 12+) se instala
        // desde el repositorio apt de Anthropic y se abre con el comando
        // `claude-desktop`. Como en Windows, recibe la ruta del `.mcpb` como argumento.
        // Una app abierta desde el menú puede no tener todo el PATH: se mira también
        // la ruta de los paquetes del sistema.
        which::which("claude-desktop")
            .ok()
            .or_else(|| Some(PathBuf::from("/usr/bin/claude-desktop")).filter(|p| p.exists()))
            .map(DesktopLauncher::Exe)
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    {
        None
    }
}

/// Versión de la extensión de Kiba registrada en una carpeta de datos de Claude Desktop.
///
/// El registro no tiene siempre la misma forma: Claude Desktop 6 (Microsoft Store)
/// copia el manifest y la versión en cada entrada; la beta de Linux (18.x) guarda
/// solo el id, y el manifest queda en `Claude Extensions/<id>/manifest.json`.
fn installed_extension_version(data_dir: &Path) -> Option<String> {
    kiba_extensions(data_dir).into_iter().find_map(|e| e.version)
}

fn extensions_registry_file(data_dir: &Path) -> PathBuf {
    data_dir.join("extensions-installations.json")
}

/// El id viene del registro de Claude, pero se usa como nombre de carpeta.
fn safe_extension_id(id: &str) -> bool {
    !id.is_empty() && !id.contains(['/', '\\']) && !id.contains("..")
}

/// Una entrada de Kiba en el registro de extensiones de Claude Desktop.
struct KibaExtension {
    /// Clave de la entrada en el registro.
    key: String,
    /// Nombre de su carpeta en `Claude Extensions` (el `id`, o la clave si falta).
    id: String,
    version: Option<String>,
}

/// Entradas de Kiba en el registro de extensiones de una carpeta de datos.
fn kiba_extensions(data_dir: &Path) -> Vec<KibaExtension> {
    let Ok(content) = fs::read_to_string(extensions_registry_file(data_dir)) else {
        return vec![];
    };
    let Ok(registry) = serde_json::from_str::<Value>(&content) else {
        return vec![];
    };
    let Some(entries) = registry.get("extensions").and_then(|e| e.as_object()) else {
        return vec![];
    };
    entries
        .iter()
        .filter_map(|(key, ext)| {
            let id = ext.get("id").and_then(|v| v.as_str()).unwrap_or(key).to_string();
            let manifest = ext.get("manifest").cloned().or_else(|| {
                if !safe_extension_id(&id) {
                    return None;
                }
                let path = data_dir.join("Claude Extensions").join(&id).join("manifest.json");
                serde_json::from_str::<Value>(&fs::read_to_string(path).ok()?).ok()
            })?;
            if manifest.get("name").and_then(|n| n.as_str()) != Some(EXTENSION_NAME) {
                return None;
            }
            let version = ext
                .get("version")
                .or_else(|| manifest.get("version"))
                .and_then(|v| v.as_str())
                .map(str::to_string);
            Some(KibaExtension { key: key.clone(), id, version })
        })
        .collect()
}

/// Quita la extensión de Kiba de una carpeta de datos de Claude Desktop, como lo
/// hace Claude Desktop al desinstalarla: la entrada del registro (con copia previa),
/// la carpeta de la extensión y sus ajustes. Solo con Claude Desktop cerrado: si
/// está abierto, tiene el registro en memoria y lo puede volver a escribir.
/// Devuelve `true` si había algo que quitar.
fn remove_kiba_extension(data_dir: &Path) -> Result<(bool, Option<String>), Failure> {
    let found = kiba_extensions(data_dir);
    if found.is_empty() {
        return Ok((false, None));
    }
    let registry_file = extensions_registry_file(data_dir);
    let mut registry = read_config(&registry_file)?.unwrap_or_else(|| json!({}));
    let backup_path = backup(&registry_file)?;
    if let Some(entries) = registry.get_mut("extensions").and_then(|e| e.as_object_mut()) {
        for ext in &found {
            entries.remove(&ext.key);
        }
    }
    write_config(&registry_file, &registry)?;
    for ext in found.iter().filter(|e| safe_extension_id(&e.id)) {
        let folder = data_dir.join("Claude Extensions").join(&ext.id);
        if folder.is_dir() {
            fs::remove_dir_all(&folder).map_err(|e| failure("extension_delete_failed", e))?;
        }
        let settings = data_dir.join("Claude Extensions Settings").join(format!("{}.json", ext.id));
        if settings.is_file() {
            fs::remove_file(&settings).map_err(|e| failure("extension_delete_failed", e))?;
        }
    }
    Ok((true, backup_path))
}

/// ¿Está abierto Claude Desktop? Se busca por la ruta del programa, porque en
/// Windows Claude Code también se llama `claude.exe`.
fn claude_desktop_running() -> bool {
    use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};
    let mut sys = System::new();
    sys.refresh_processes_specifics(
        ProcessesToUpdate::All,
        true,
        ProcessRefreshKind::nothing().with_exe(UpdateKind::Always),
    );
    sys.processes().values().any(|p| {
        p.exe()
            .map(|exe| is_claude_desktop_exe(&exe.to_string_lossy()))
            .unwrap_or(false)
    })
}

/// Rutas del programa de Claude Desktop en cada sistema.
fn is_claude_desktop_exe(path: &str) -> bool {
    let p = path.replace('\\', "/").to_lowercase();
    // Windows: versión de la Microsoft Store y versión clásica.
    (p.contains("/windowsapps/claude_") && p.ends_with("/claude.exe"))
        || p.contains("/anthropicclaude/")
        // macOS: la app y sus procesos auxiliares.
        || p.contains("/claude.app/contents/")
        // Linux: paquete de Anthropic.
        || p.starts_with("/usr/lib/claude-desktop/")
        || p.ends_with("/claude-desktop")
}

fn desktop_config_file(data_dir: &Path) -> PathBuf {
    data_dir.join("claude_desktop_config.json")
}

/// Estado de Claude Desktop a partir de sus carpetas de datos.
fn detect_claude_desktop_in(data_dirs: &[PathBuf], app_installed: bool, bundled: &str) -> McpClient {
    let versions: Vec<String> = data_dirs.iter().filter_map(|d| installed_extension_version(d)).collect();
    // Instalaciones de antes de la extensión: `npx -y kiba-mcp` en su archivo de configuración.
    let old_entry = data_dirs.iter().any(|d| kiba_entry(&desktop_config_file(d)).is_some());
    McpClient {
        id: "claude-desktop".to_string(),
        name: "Claude Desktop".to_string(),
        config_path: data_dirs
            .first()
            .map(|d| d.to_string_lossy().to_string())
            .unwrap_or_default(),
        method: "extension".to_string(),
        exists: app_installed,
        already_installed: !versions.is_empty() || old_entry,
        up_to_date: !versions.is_empty() && versions.iter().all(|v| v == bundled) && !old_entry,
    }
}

fn detect_claude_desktop() -> McpClient {
    detect_claude_desktop_in(
        &claude_desktop_data_dirs(),
        claude_desktop_launcher().is_some(),
        &bundled_extension_version(),
    )
}

#[tauri::command]
fn detect_clients() -> Vec<McpClient> {
    let mut out = vec![detect_claude_desktop()];
    if let Some(p) = cursor_config_path() {
        out.push(detect_config_client("cursor", "Cursor", p));
    }
    if let Some(p) = claude_code_config_path() {
        out.push(detect_config_client("claude-code", "Claude Code (CLI)", p));
    }
    out
}

// ─── Resultado ────────────────────────────────────────────────

/// Por qué falló un paso: `code` es estable y la interfaz lo traduce; `detail` es
/// el error del sistema tal cual (va aparte, en letra chica, para soporte).
#[derive(Debug, PartialEq)]
pub struct Failure {
    pub code: &'static str,
    pub detail: Option<String>,
}

fn failure(code: &'static str, detail: impl ToString) -> Failure {
    Failure { code, detail: Some(detail.to_string()) }
}

fn failure_code(code: &'static str) -> Failure {
    Failure { code, detail: None }
}

/// Resultado de un cliente. La interfaz arma el texto en el idioma del usuario a
/// partir de `code` (por ejemplo `installed`, `desktop_confirm`, `invalid_json`).
#[derive(Serialize, Debug)]
pub struct InstallResult {
    pub client_id: String,
    pub ok: bool,
    /// El instalador hizo su parte y falta un paso del usuario en el cliente
    /// (confirmar la extensión en Claude Desktop, o cerrarlo para poder quitarla).
    pub needs_user: bool,
    pub code: String,
    pub detail: Option<String>,
    pub backup_path: Option<String>,
}

impl InstallResult {
    fn ok(id: &str, code: &str, backup_path: Option<String>) -> Self {
        Self { client_id: id.to_string(), ok: true, needs_user: false, code: code.to_string(), detail: None, backup_path }
    }
    fn fail(id: &str, f: Failure, backup_path: Option<String>) -> Self {
        Self { client_id: id.to_string(), ok: false, needs_user: false, code: f.code.to_string(), detail: f.detail, backup_path }
    }
    fn needs_user(id: &str, code: &str, backup_path: Option<String>) -> Self {
        Self { client_id: id.to_string(), ok: true, needs_user: true, code: code.to_string(), detail: None, backup_path }
    }
}

// ─── Archivos de configuración ────────────────────────────────

/// Lee y parsea la config. `Ok(None)` si no existe o está vacía;
/// `Err` con mensaje accionable si el JSON es inválido (no se toca el archivo).
fn read_config(path: &Path) -> Result<Option<Value>, Failure> {
    if !path.exists() {
        return Ok(None);
    }
    let content = fs::read_to_string(path).map_err(|e| failure("read_failed", e))?;
    if content.trim().is_empty() {
        return Ok(None);
    }
    serde_json::from_str(&content).map(Some).map_err(|e| failure("invalid_json", e))
}

/// Copia el archivo a `<name>.json.bak` antes de modificar. `Ok(None)` si aún no existe.
fn backup(path: &Path) -> Result<Option<String>, Failure> {
    if !path.exists() {
        return Ok(None);
    }
    let bak = path.with_extension("json.bak");
    fs::copy(path, &bak).map_err(|e| failure("backup_failed", e))?;
    Ok(Some(bak.to_string_lossy().to_string()))
}

/// Escritura ATÓMICA: vuelca a un `.json.tmp` y luego renombra sobre el destino.
/// Evita dejar la config a medio escribir si el proceso muere a mitad.
fn write_atomic(path: &Path, contents: &str) -> std::io::Result<()> {
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, contents)?;
    fs::rename(&tmp, path)
}

fn write_config(path: &Path, config: &Value) -> Result<(), Failure> {
    let pretty = serde_json::to_string_pretty(config).map_err(|e| failure("write_failed", e))?;
    write_atomic(path, &pretty).map_err(|e| failure("write_failed", e))
}

/// Inserta/actualiza `mcpServers.kiba` con la entrada de ese cliente. Crea `mcpServers` si falta.
/// `Err` si el root o `mcpServers` existen pero no son objetos (no se corrompe nada).
fn inject_kiba(config: &mut Value, block: Value) -> Result<(), Failure> {
    let obj = config
        .as_object_mut()
        .ok_or_else(|| failure("bad_structure", "the file is not a JSON object"))?;
    let mcp_servers = obj
        .entry("mcpServers".to_string())
        .or_insert_with(|| json!({}));
    match mcp_servers.as_object_mut() {
        Some(map) => {
            map.insert("kiba".to_string(), block);
            Ok(())
        }
        None => Err(failure("bad_structure", "`mcpServers` is not an object")),
    }
}

/// Quita `mcpServers.kiba`. Devuelve `true` si estaba presente. Si `mcpServers`
/// queda vacío, elimina también esa clave (config limpia).
fn remove_kiba(config: &mut Value) -> bool {
    let Some(obj) = config.as_object_mut() else {
        return false;
    };
    let Some(mcp) = obj.get_mut("mcpServers").and_then(|m| m.as_object_mut()) else {
        return false;
    };
    let removed = mcp.remove("kiba").is_some();
    if mcp.is_empty() {
        obj.remove("mcpServers");
    }
    removed
}

/// Quita la entrada `kiba` de un archivo, con copia previa. Preserva el resto de
/// `mcpServers` y cualquier otro ajuste. NO restaura el `.bak` (pudo quedar
/// contaminado al reinstalar). `Ok((false, None))` si no había entrada: no se toca.
fn remove_entry_at(path: &Path) -> Result<(bool, Option<String>), Failure> {
    let Some(mut config) = read_config(path)? else {
        return Ok((false, None));
    };
    if config.get("mcpServers").and_then(|m| m.get("kiba")).is_none() {
        return Ok((false, None));
    }
    let backup_path = backup(path)?;
    remove_kiba(&mut config);
    write_config(path, &config)?;
    Ok((true, backup_path))
}

// ─── Instalar ─────────────────────────────────────────────────

fn install_config_client(client: &McpClient) -> InstallResult {
    let id = client.id.as_str();
    let path = PathBuf::from(&client.config_path);
    if !client.exists {
        return InstallResult::fail(id, failure_code("not_installed"), None);
    }

    let mut config = match read_config(&path) {
        Ok(Some(v)) => v,
        Ok(None) => json!({}),
        Err(e) => return InstallResult::fail(id, e, None),
    };
    let backup_path = match backup(&path) {
        Ok(b) => b,
        Err(e) => return InstallResult::fail(id, e, None),
    };
    if let Err(e) = inject_kiba(&mut config, mcp_block_for(id)) {
        return InstallResult::fail(id, e, backup_path);
    }
    if let Err(e) = write_config(&path, &config) {
        return InstallResult::fail(id, e, backup_path);
    }
    InstallResult::ok(id, "installed", backup_path)
}

/// Quita el prefijo `\\?\` que Windows agrega a las rutas de recursos. Claude Desktop toma
/// una ruta con ese prefijo por una ruta de red y la ignora («Ignoring UNC path argument»),
/// así que no abría la ventana de instalación de la extensión.
fn without_verbatim_prefix(path: &Path) -> PathBuf {
    let s = path.to_string_lossy();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    match s.strip_prefix(r"\\?\") {
        Some(rest) => PathBuf::from(rest),
        None => path.to_path_buf(),
    }
}

/// Abre la extensión con Claude Desktop, que muestra su ventana de instalación.
fn open_in_claude_desktop(extension: &Path) -> Result<(), Failure> {
    let extension = &without_verbatim_prefix(extension);
    let launcher = claude_desktop_launcher().ok_or_else(|| failure_code("not_installed"))?;
    let result = match launcher {
        DesktopLauncher::Exe(exe) => std::process::Command::new(exe).arg(extension).spawn().map(|_| ()),
        DesktopLauncher::MacApp(app) => std::process::Command::new("open")
            .arg("-a")
            .arg(app)
            .arg(extension)
            .spawn()
            .map(|_| ()),
        DesktopLauncher::Association => {
            return tauri_plugin_opener::open_path(extension, None::<&str>)
                .map_err(|e| failure("open_failed", e));
        }
    };
    result.map_err(|e| failure("open_failed", e))
}

fn install_claude_desktop(client: &McpClient, extension: Option<PathBuf>) -> InstallResult {
    let id = client.id.as_str();
    // La entrada vieja (`npx -y kiba-mcp`) se quita para no tener Kiba dos veces.
    let mut backup_path = None;
    for dir in claude_desktop_data_dirs() {
        match remove_entry_at(&desktop_config_file(&dir)) {
            Ok((_, b)) => backup_path = backup_path.or(b),
            Err(e) => return InstallResult::fail(id, e, backup_path),
        }
    }
    let Some(extension) = extension.filter(|p| p.exists()) else {
        return InstallResult::fail(id, failure_code("extension_missing"), backup_path);
    };
    match open_in_claude_desktop(&extension) {
        Ok(()) => InstallResult::needs_user(id, "desktop_confirm", backup_path),
        Err(e) => InstallResult::fail(id, e, backup_path),
    }
}

fn bundled_extension_path(app: &AppHandle) -> Option<PathBuf> {
    app.path().resolve(EXTENSION_RESOURCE, BaseDirectory::Resource).ok()
}

#[tauri::command]
fn install(app: AppHandle, client_ids: Vec<String>) -> Vec<InstallResult> {
    let detected = detect_clients();
    client_ids
        .into_iter()
        .map(|id| match detected.iter().find(|c| c.id == id) {
            Some(c) if !c.exists => InstallResult::fail(&c.id, failure_code("not_installed"), None),
            Some(c) if c.method == "extension" => install_claude_desktop(c, bundled_extension_path(&app)),
            Some(c) => install_config_client(c),
            None => InstallResult::fail(&id, failure_code("unknown_client"), None),
        })
        .collect()
}

// ─── Quitar ───────────────────────────────────────────────────

fn uninstall_config_client(client: &McpClient) -> InstallResult {
    let id = client.id.as_str();
    match remove_entry_at(Path::new(&client.config_path)) {
        Ok((true, backup_path)) => InstallResult::ok(id, "removed", backup_path),
        Ok((false, _)) => InstallResult::ok(id, "not_configured", None),
        Err(e) => InstallResult::fail(id, e, None),
    }
}

/// Quita la entrada vieja (`npx`), si la hay, y la extensión. La extensión solo se
/// quita con Claude Desktop cerrado: si está abierto, el resultado le pide al
/// usuario cerrarlo y volver a pulsar Quitar.
fn uninstall_claude_desktop(client: &McpClient) -> InstallResult {
    uninstall_claude_desktop_in(&client.id, &claude_desktop_data_dirs(), claude_desktop_running())
}

fn uninstall_claude_desktop_in(id: &str, dirs: &[PathBuf], running: bool) -> InstallResult {
    let mut backup_path = None;
    for dir in dirs {
        match remove_entry_at(&desktop_config_file(dir)) {
            Ok((_, b)) => backup_path = backup_path.or(b),
            Err(e) => return InstallResult::fail(id, e, backup_path),
        }
    }
    let has_extension = dirs.iter().any(|d| !kiba_extensions(d).is_empty());
    if !has_extension {
        return InstallResult::ok(id, "removed", backup_path);
    }
    if running {
        return InstallResult::needs_user(id, "desktop_close_first", backup_path);
    }
    for dir in dirs {
        match remove_kiba_extension(dir) {
            Ok((_, b)) => backup_path = backup_path.or(b),
            Err(e) => return InstallResult::fail(id, e, backup_path),
        }
    }
    InstallResult::ok(id, "removed", backup_path)
}

/// Credencial que guarda el conector local (`kiba-mcp`, la extensión de Claude
/// Desktop y las entradas viejas de `npx`) al iniciar sesión. Cursor y Claude
/// Code, conectados por dirección, guardan la suya dentro del propio cliente.
fn saved_credential_path() -> Option<PathBuf> {
    home().map(|h| h.join(".config").join("kiba").join("token.json"))
}

/// ¿Alguna entrada `kiba` lanza el conector local (y por tanto usa la credencial)?
fn uses_local_connector(entry: &Value) -> bool {
    entry.get("command").is_some()
}

/// La credencial se borra cuando ya nada la va a usar: no queda ninguna entrada
/// que lance el conector local ni la extensión de Claude Desktop. Se mira después
/// de quitar: si Claude Desktop estaba abierto, la extensión sigue ahí y la
/// credencial se conserva hasta que el usuario lo cierre y vuelva a pulsar Quitar.
fn credential_still_needed() -> bool {
    let desktop_dirs = claude_desktop_data_dirs();
    let config_files = [cursor_config_path(), claude_code_config_path()]
        .into_iter()
        .flatten()
        .chain(desktop_dirs.iter().map(|d| desktop_config_file(d)));
    let local_entry = config_files.filter_map(|p| kiba_entry(&p)).any(|e| uses_local_connector(&e));
    let extension = desktop_dirs.iter().any(|d| !kiba_extensions(d).is_empty());
    local_entry || extension
}

/// Borra la credencial guardada. `Ok(true)` si había una.
fn forget_credential(path: &Path) -> Result<bool, Failure> {
    if !path.exists() {
        return Ok(false);
    }
    fs::remove_file(path).map_err(|e| failure("credential_delete_failed", e))?;
    Ok(true)
}

#[tauri::command]
fn uninstall(client_ids: Vec<String>) -> Vec<InstallResult> {
    let detected = detect_clients();
    let mut results: Vec<InstallResult> = client_ids
        .into_iter()
        .map(|id| match detected.iter().find(|c| c.id == id) {
            Some(c) if c.method == "extension" => uninstall_claude_desktop(c),
            Some(c) => uninstall_config_client(c),
            None => InstallResult::fail(&id, failure_code("unknown_client"), None),
        })
        .collect();
    if !credential_still_needed() {
        if let Some(path) = saved_credential_path() {
            match forget_credential(&path) {
                Ok(true) => results.push(InstallResult::ok("credential", "credential_deleted", None)),
                Ok(false) => {}
                Err(e) => results.push(InstallResult::fail("credential", e, None)),
            }
        }
    }
    results
}

/// Cierra el instalador. `window.close()` desde la página no cierra la app en
/// todos los sistemas (en macOS no hacía nada).
#[tauri::command]
fn quit(app: AppHandle) {
    app.exit(0);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![detect_clients, install, uninstall, quit])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("kiba-installer-{}-{}", tag, std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn config_client(id: &str, path: &Path) -> McpClient {
        detect_config_client(id, id, path.to_path_buf())
    }

    #[test]
    fn inject_adds_kiba_and_preserves_others() {
        let mut c = json!({ "mcpServers": { "other": { "command": "x" } } });
        inject_kiba(&mut c, mcp_block_for("cursor")).unwrap();
        assert!(c["mcpServers"]["kiba"].is_object());
        assert!(c["mcpServers"]["other"].is_object()); // preservado
    }

    #[test]
    fn inject_is_idempotent() {
        let mut c = json!({});
        inject_kiba(&mut c, mcp_block_for("cursor")).unwrap();
        inject_kiba(&mut c, mcp_block_for("cursor")).unwrap();
        assert!(c["mcpServers"]["kiba"].is_object()); // un solo objeto kiba, sin duplicar
    }

    #[test]
    fn inject_errors_on_non_object_mcpservers() {
        let mut c = json!({ "mcpServers": [] });
        assert_eq!(inject_kiba(&mut c, mcp_block_for("cursor")).unwrap_err().code, "bad_structure");
    }

    #[test]
    fn invalid_json_fails_with_its_code_and_leaves_the_file_alone() {
        let dir = temp_dir("invalid-json");
        let path = dir.join("mcp.json");
        fs::write(&path, "{ esto no es json").unwrap();
        let r = install_config_client(&config_client("cursor", &path));
        assert!(!r.ok);
        assert_eq!(r.code, "invalid_json");
        assert!(r.detail.is_some(), "el detalle técnico va aparte, para soporte");
        assert_eq!(fs::read_to_string(&path).unwrap(), "{ esto no es json");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn claude_code_and_cursor_use_the_remote_connector() {
        assert_eq!(mcp_block_for("claude-code"), json!({ "type": "http", "url": REMOTE_MCP_URL }));
        assert_eq!(mcp_block_for("cursor"), json!({ "url": REMOTE_MCP_URL }));
    }

    #[test]
    fn reinstall_replaces_an_old_npx_entry() {
        // Instalación vieja de Cursor: `npx -y kiba-mcp`. Al reinstalar queda la remota.
        let mut c = json!({ "mcpServers": { "kiba": { "command": "npx", "args": ["-y", "kiba-mcp"] } } });
        inject_kiba(&mut c, mcp_block_for("cursor")).unwrap();
        assert_eq!(c["mcpServers"]["kiba"], json!({ "url": REMOTE_MCP_URL }));
    }

    #[test]
    fn remove_takes_out_kiba_keeps_others() {
        let mut c = json!({ "mcpServers": { "kiba": { "command": "npx" }, "other": { "command": "x" } } });
        assert!(remove_kiba(&mut c));
        assert!(c["mcpServers"].get("kiba").is_none());
        assert!(c["mcpServers"]["other"].is_object());
    }

    #[test]
    fn remove_drops_empty_mcpservers_and_returns_false_when_absent() {
        let mut c = json!({ "mcpServers": { "kiba": {} } });
        assert!(remove_kiba(&mut c));
        assert!(c.get("mcpServers").is_none()); // quedó vacío → eliminado
        assert!(!remove_kiba(&mut c)); // ya no está
    }

    #[test]
    fn old_installation_is_detected_as_outdated_and_updated() {
        let dir = temp_dir("upd");
        let path = dir.join("mcp.json");
        fs::write(&path, r#"{"mcpServers":{"kiba":{"command":"npx","args":["-y","kiba-mcp"]}}}"#).unwrap();

        let before = config_client("cursor", &path);
        assert!(before.already_installed);
        assert!(!before.up_to_date, "la entrada npx vieja no es la actual");

        assert!(install_config_client(&before).ok);
        let after = config_client("cursor", &path);
        assert!(after.up_to_date, "tras instalar queda la entrada remota");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn install_then_uninstall_roundtrip_on_temp_file() {
        let dir = temp_dir("roundtrip");
        let path = dir.join("cfg.json");
        // config previa con OTRO mcp server que debe sobrevivir
        fs::write(&path, r#"{"mcpServers":{"other":{"command":"x"}},"theme":"dark"}"#).unwrap();
        let client = config_client("cursor", &path);

        let r = install_config_client(&client);
        assert!(r.ok, "install: {} {:?}", r.code, r.detail);
        let after: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert!(after["mcpServers"]["kiba"].is_object());
        assert!(after["mcpServers"]["other"].is_object()); // preservado
        assert_eq!(after["theme"], "dark"); // resto de la config intacto

        // re-install no duplica
        assert!(install_config_client(&client).ok);

        let u = uninstall_config_client(&client);
        assert!(u.ok, "uninstall: {} {:?}", u.code, u.detail);
        let after2: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert!(after2.get("mcpServers").and_then(|m| m.get("kiba")).is_none(), "kiba debe irse");
        assert!(after2["mcpServers"]["other"].is_object(), "otros servers se preservan");
        assert_eq!(after2["theme"], "dark");

        // uninstall idempotente
        assert!(uninstall_config_client(&client).ok);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn absent_client_is_not_installed_into() {
        let dir = temp_dir("absent");
        let path = dir.join("no-such-client").join("mcp.json");
        let c = config_client("cursor", &path);
        assert!(!c.exists, "sin la carpeta de Cursor, Cursor no está instalado");
        let r = install_config_client(&c);
        assert!(!r.ok);
        assert_eq!(r.code, "not_installed");
        assert!(!path.parent().unwrap().exists(), "no se crea la carpeta de un cliente ausente");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn claude_code_counts_as_installed_with_its_config_file() {
        let dir = temp_dir("cc");
        let path = dir.join(".claude.json");
        // Sin archivo ni carpeta `.claude`, solo cuenta si el comando `claude` existe.
        assert_eq!(client_installed("claude-code", &path), which::which("claude").is_ok());
        fs::write(&path, "{}").unwrap();
        assert!(client_installed("claude-code", &path));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_extension_path_reaches_claude_desktop_without_the_verbatim_prefix() {
        assert_eq!(
            without_verbatim_prefix(Path::new(r"\\?\C:\Users\ana\AppData\Local\Kiba Installer\kiba.mcpb")),
            PathBuf::from(r"C:\Users\ana\AppData\Local\Kiba Installer\kiba.mcpb")
        );
        assert_eq!(
            without_verbatim_prefix(Path::new(r"\\?\UNC\server\share\kiba.mcpb")),
            PathBuf::from(r"\\server\share\kiba.mcpb")
        );
        assert_eq!(
            without_verbatim_prefix(Path::new("/usr/lib/kiba-installer/kiba.mcpb")),
            PathBuf::from("/usr/lib/kiba-installer/kiba.mcpb")
        );
    }

    #[test]
    fn only_entries_that_launch_the_local_connector_use_the_credential() {
        assert!(uses_local_connector(&json!({ "command": "npx", "args": ["-y", "kiba-mcp"] })));
        assert!(!uses_local_connector(&mcp_block_for("cursor")));
        assert!(!uses_local_connector(&mcp_block_for("claude-code")));
    }

    #[test]
    fn forgetting_the_credential_deletes_only_that_file() {
        let dir = temp_dir("cred");
        let token = dir.join("token.json");
        let other = dir.join("other.json");
        fs::write(&token, "{}").unwrap();
        fs::write(&other, "{}").unwrap();
        assert!(forget_credential(&token).unwrap());
        assert!(!token.exists());
        assert!(other.exists());
        assert!(!forget_credential(&token).unwrap(), "sin credencial no hay nada que borrar");
        let _ = fs::remove_dir_all(&dir);
    }

    // ─── Claude Desktop ───

    fn write_registry(dir: &Path, name: &str, version: &str) {
        let registry = json!({ "extensions": { format!("local.mcpb.{0}.{0}", name): {
            "id": format!("local.mcpb.{0}.{0}", name),
            "version": version,
            "manifest": { "name": name, "version": version }
        } } });
        fs::write(dir.join("extensions-installations.json"), registry.to_string()).unwrap();
    }

    #[test]
    fn bundled_version_comes_from_the_connector_package() {
        let pkg: Value = serde_json::from_str(include_str!("../../../mcp-server/package.json")).unwrap();
        assert_eq!(bundled_extension_version(), pkg["version"].as_str().unwrap());
        assert!(!bundled_extension_version().is_empty());
    }

    #[test]
    fn desktop_without_kiba_is_not_installed() {
        let dir = temp_dir("cd-empty");
        write_registry(&dir, "other-extension", "1.0.0");
        let c = detect_claude_desktop_in(&[dir.clone()], true, "0.1.9");
        assert_eq!(c.method, "extension");
        assert!(c.exists);
        assert!(!c.already_installed);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn desktop_with_current_extension_is_up_to_date() {
        let dir = temp_dir("cd-current");
        write_registry(&dir, EXTENSION_NAME, "0.1.9");
        let c = detect_claude_desktop_in(&[dir.clone()], true, "0.1.9");
        assert!(c.already_installed);
        assert!(c.up_to_date);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn desktop_with_older_extension_needs_update() {
        let dir = temp_dir("cd-old-ext");
        write_registry(&dir, EXTENSION_NAME, "0.1.8");
        let c = detect_claude_desktop_in(&[dir.clone()], true, "0.1.9");
        assert!(c.already_installed);
        assert!(!c.up_to_date);
        let _ = fs::remove_dir_all(&dir);
    }

    /// Registro como el de la beta de Linux (Claude Desktop 18.x): solo el id; el
    /// manifest está en la carpeta de la extensión.
    fn write_linux_registry(dir: &Path, name: &str, version: &str) {
        let id = format!("local.mcpb.{0}.{0}", name);
        let registry = json!({ "extensions": { &id: {
            "hash": "abc", "signatureInfo": { "status": "unsigned" }, "source": "local",
            "id": &id, "installedAt": "2026-12-05T01:20:42.672Z"
        } } });
        fs::write(dir.join("extensions-installations.json"), registry.to_string()).unwrap();
        let ext_dir = dir.join("Claude Extensions").join(&id);
        fs::create_dir_all(&ext_dir).unwrap();
        fs::write(ext_dir.join("manifest.json"), json!({ "name": name, "version": version }).to_string()).unwrap();
    }

    #[test]
    fn linux_registry_reads_the_version_from_the_extension_folder() {
        let dir = temp_dir("cd-linux");
        write_linux_registry(&dir, EXTENSION_NAME, "0.1.9");
        assert_eq!(installed_extension_version(&dir).as_deref(), Some("0.1.9"));
        assert!(detect_claude_desktop_in(&[dir.clone()], true, "0.1.9").up_to_date);
        assert!(!detect_claude_desktop_in(&[dir.clone()], true, "0.2.0").up_to_date);
        let _ = fs::remove_dir_all(&dir);

        let other = temp_dir("cd-linux-other");
        write_linux_registry(&other, "other-extension", "1.0.0");
        assert_eq!(installed_extension_version(&other), None);
        let _ = fs::remove_dir_all(&other);
    }

    #[test]
    fn desktop_npx_entry_counts_as_an_old_installation() {
        let dir = temp_dir("cd-npx");
        write_registry(&dir, EXTENSION_NAME, "0.1.9");
        fs::write(
            desktop_config_file(&dir),
            r#"{"mcpServers":{"kiba":{"command":"cmd","args":["/c","npx","-y","kiba-mcp"]}}}"#,
        )
        .unwrap();
        let c = detect_claude_desktop_in(&[dir.clone()], true, "0.1.9");
        assert!(c.already_installed);
        assert!(!c.up_to_date, "con la entrada vieja, Kiba quedaría dos veces");

        // Al instalar o quitar, la entrada vieja sale y lo demás se conserva.
        let (removed, backup) = remove_entry_at(&desktop_config_file(&dir)).unwrap();
        assert!(removed);
        assert!(backup.is_some());
        assert!(detect_claude_desktop_in(&[dir.clone()], true, "0.1.9").up_to_date);
        let _ = fs::remove_dir_all(&dir);
    }

    /// Carpeta de datos con Kiba (registro de la beta de Linux) y otra extensión.
    fn desktop_dir_with_kiba(tag: &str) -> PathBuf {
        let dir = temp_dir(tag);
        write_linux_registry(&dir, EXTENSION_NAME, "0.1.9");
        let mut registry: Value =
            serde_json::from_str(&fs::read_to_string(extensions_registry_file(&dir)).unwrap()).unwrap();
        registry["extensions"]["local.mcpb.other.other"] = json!({ "id": "local.mcpb.other.other",
            "manifest": { "name": "other", "version": "1.0.0" } });
        fs::write(extensions_registry_file(&dir), registry.to_string()).unwrap();
        let settings = dir.join("Claude Extensions Settings");
        fs::create_dir_all(&settings).unwrap();
        fs::write(settings.join("local.mcpb.kiba.kiba.json"), r#"{"isEnabled":true}"#).unwrap();
        dir
    }

    #[test]
    fn removing_the_extension_leaves_the_other_extensions() {
        let dir = desktop_dir_with_kiba("cd-remove");
        let (removed, backup) = remove_kiba_extension(&dir).unwrap();
        assert!(removed);
        assert!(backup.is_some());
        assert_eq!(installed_extension_version(&dir), None);
        assert!(!dir.join("Claude Extensions").join("local.mcpb.kiba.kiba").exists());
        assert!(!dir.join("Claude Extensions Settings").join("local.mcpb.kiba.kiba.json").exists());
        let registry: Value =
            serde_json::from_str(&fs::read_to_string(extensions_registry_file(&dir)).unwrap()).unwrap();
        assert!(registry["extensions"].get("local.mcpb.other.other").is_some());
        // Sin Kiba, no hay nada que quitar.
        assert!(!remove_kiba_extension(&dir).unwrap().0);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn removing_the_extension_with_the_store_registry() {
        let dir = temp_dir("cd-remove-store");
        write_registry(&dir, EXTENSION_NAME, "0.1.9");
        assert!(remove_kiba_extension(&dir).unwrap().0);
        assert_eq!(installed_extension_version(&dir), None);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn uninstall_waits_while_claude_desktop_is_open() {
        let dir = desktop_dir_with_kiba("cd-open");
        let r = uninstall_claude_desktop_in("claude-desktop", &[dir.clone()], true);
        assert!(r.ok && r.needs_user);
        assert_eq!(r.code, "desktop_close_first");
        assert!(installed_extension_version(&dir).is_some(), "con Claude abierto no se toca el registro");

        let r = uninstall_claude_desktop_in("claude-desktop", &[dir.clone()], false);
        assert!(r.ok && !r.needs_user);
        assert_eq!(r.code, "removed");
        assert_eq!(installed_extension_version(&dir), None);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn claude_desktop_is_told_apart_from_claude_code() {
        for desktop in [
            r"C:\Program Files\WindowsApps\Claude_18.0.0.0_x64__abc123\app\claude.exe",
            r"C:\Users\ana\AppData\Local\AnthropicClaude\app-0.14.10\claude.exe",
            "/Applications/Claude.app/Contents/MacOS/Claude",
            "/Applications/Claude.app/Contents/Frameworks/Claude Helper.app/Contents/MacOS/Claude Helper",
            "/usr/lib/claude-desktop/claude-desktop",
        ] {
            assert!(is_claude_desktop_exe(desktop), "{desktop}");
        }
        for other in [
            r"C:\Users\ana\.local\bin\claude.exe",
            "/Users/ana/.local/bin/claude",
            "/usr/local/bin/claude",
            "/Applications/Cursor.app/Contents/MacOS/Cursor",
        ] {
            assert!(!is_claude_desktop_exe(other), "{other}");
        }
    }

    /// Para probar a mano en un equipo: `KIBA_PRINT_RUNNING=1 cargo test -- --nocapture running`.
    #[test]
    fn running_detection_does_not_panic() {
        let running = claude_desktop_running();
        if std::env::var("KIBA_PRINT_RUNNING").is_ok() {
            println!("Claude Desktop abierto: {running}");
        }
    }
}
