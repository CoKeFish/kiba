// Tauri APIs are exposed on `window.__TAURI__` when running inside the Tauri shell.
// Use the bundled JS API for `invoke` and the opener plugin for opening URLs.
import { t, has, getLang, setLang, applyStaticTexts } from "./i18n.js";

const { invoke } = window.__TAURI__.core;
const { openUrl } = window.__TAURI__.opener;

const DASHBOARD_URL = "https://app.kiba.tools";

let detectedClients = [];
let selectedIds = new Set();
let mode = "install"; // "install" | "uninstall"
// Último resultado, para volver a pintarlo si el usuario cambia de idioma.
let lastRun = null; // { isInstall, results }

const $ = (id) => document.getElementById(id);

// Iconos de línea, con los mismos trazos que usa el panel (Lucide).
const svg = (paths, size = 18) =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
const ICONS = {
  ok: '<path d="M20 6 9 17l-5-5"/>',
  fail: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  pending: '<path d="M5 12h14"/><path d="m12 5 7 7-7 7"/>',
  partial:
    '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
  "claude-desktop": '<rect width="20" height="14" x="2" y="3" rx="2"/><path d="M8 21h8"/><path d="M12 17v4"/>',
  cursor:
    '<path d="M4.037 4.688a.495.495 0 0 1 .651-.651l16 6.5a.5.5 0 0 1-.063.947l-6.124 1.58a2 2 0 0 0-1.438 1.435l-1.579 6.126a.5.5 0 0 1-.947.063z"/>',
  "claude-code": '<path d="m7 11 2-2-2-2"/><path d="M11 13h4"/><rect width="18" height="18" x="3" y="3" rx="2" ry="2"/>',
  credential: '<path d="m15.5 7.5 2.3 2.3a1 1 0 0 0 1.4 0l2.1-2.1a1 1 0 0 0 0-1.4L19 4"/><path d="m21 2-9.6 9.6"/><circle cx="7.5" cy="15.5" r="5.5"/>',
  plug: '<path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/>',
};

const LANG_ORDER = ["en", "es", "pt"];
const LANG_NAMES = { en: "English", es: "Español", pt: "Português" };
const nextLang = () => LANG_ORDER[(LANG_ORDER.indexOf(getLang()) + 1) % LANG_ORDER.length];

function showScreen(name) {
  document.querySelectorAll(".screen").forEach((el) => el.classList.remove("visible"));
  $("screen-" + name).classList.add("visible");
}

function renderClients() {
  const list = $("client-list");
  list.innerHTML = "";
  for (const c of detectedClients) {
    // Una instalación vieja (otra entrada `kiba`) se puede actualizar.
    const outdated = c.already_installed && !c.up_to_date;
    // En install: seleccionable si el cliente está instalado y Kiba falta o está
    // desactualizado. En uninstall: solo si tiene Kiba.
    const selectable =
      mode === "install" ? c.exists && (!c.already_installed || outdated) : c.already_installed;
    const li = document.createElement("li");
    li.className = "client";
    if (!selectable) li.classList.add("disabled");
    if (selectedIds.has(c.id)) li.classList.add("selected");

    let tag;
    if (mode === "install") {
      tag = outdated
        ? ["update", "tag.update"]
        : c.already_installed
        ? ["already", "tag.already"]
        : c.exists
        ? ["detected", "tag.detected"]
        : ["notfound", "tag.missing"];
    } else {
      tag = c.already_installed ? ["installed", "tag.installed"] : ["notfound", "tag.missing"];
    }

    li.innerHTML = `
      <input type="checkbox" ${selectable ? "" : "disabled"} ${selectedIds.has(c.id) ? "checked" : ""} />
      <span class="client-icon">${svg(ICONS[c.id] ?? ICONS.plug)}</span>
      <div class="client-meta">
        <div class="client-name">${escapeHtml(c.name)}</div>
        <div class="client-status">${escapeHtml(clientDetail(c))}</div>
      </div>
      <span class="tag ${tag[0]}">${escapeHtml(t(tag[1]))}</span>
    `;

    if (selectable) {
      li.addEventListener("click", (e) => {
        if (e.target.tagName === "INPUT") return; // already toggled by browser
        const cb = li.querySelector('input[type="checkbox"]');
        cb.checked = !cb.checked;
        toggleSelection(c.id, cb.checked, li);
      });
      li.querySelector("input").addEventListener("change", (e) => {
        toggleSelection(c.id, e.target.checked, li);
      });
    }

    list.appendChild(li);
  }
  updateEmptyHint();
  updateInstallButton();
}

// Si no hay ningún cliente que marcar, decirlo en vez de dejar el botón apagado sin más.
function updateEmptyHint() {
  const anySelectable =
    mode === "install"
      ? detectedClients.some((c) => c.exists && !(c.already_installed && c.up_to_date))
      : detectedClients.some((c) => c.already_installed);
  const noClient = !detectedClients.some((c) => c.exists);
  const hint = $("empty-hint");
  hint.textContent = anySelectable
    ? ""
    : t(mode === "uninstall" ? "empty.uninstall" : noClient ? "empty.noclient" : "empty.uptodate");
  hint.hidden = anySelectable;
}

// Claude Desktop recibe Kiba como extensión; los demás, como entrada en su archivo.
function clientDetail(c) {
  return c.method === "extension" ? t("client.extension") : c.config_path;
}

function toggleSelection(id, checked, li) {
  if (checked) {
    selectedIds.add(id);
    li.classList.add("selected");
  } else {
    selectedIds.delete(id);
    li.classList.remove("selected");
  }
  updateInstallButton();
}

function updateInstallButton() {
  const btn = $("btn-install");
  const n = selectedIds.size;
  btn.disabled = n === 0;
  const verb = t(mode === "install" ? "btn.install" : "btn.remove");
  btn.textContent = n > 0 ? t("btn.count", { verb, n }) : verb;
}

function renderPickTexts() {
  $("mode-switch").textContent = t(mode === "install" ? "mode.to_uninstall" : "mode.to_install");
  $("pick-title").textContent = t(mode === "install" ? "pick.title.install" : "pick.title.uninstall");
  $("pick-sub").textContent = t(mode === "install" ? "pick.sub.install" : "pick.sub.uninstall");
}

function setMode(m) {
  if (mode === m) return;
  mode = m;
  selectedIds.clear();
  renderPickTexts();
  renderClients();
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

async function init() {
  showScreen("loading");
  detectedClients = await invoke("detect_clients");
  renderClients();
  showScreen("pick");
}

async function runAction() {
  const isInstall = mode === "install";
  $("installing-label").textContent = t(isInstall ? "installing" : "removing");
  showScreen("installing");
  const ids = Array.from(selectedIds);
  const results = await invoke(isInstall ? "install" : "uninstall", { clientIds: ids });
  lastRun = { isInstall, results };
  renderDone();
  showScreen("done");
}

function renderDone() {
  const { isInstall, results } = lastRun;
  renderResults(results);
  renderSummary(isInstall, results.filter((r) => r.client_id !== "credential"));
}

// El título y la nota dicen lo que de verdad pasó: todo bien, pasos pendientes o errores.
function renderSummary(isInstall, results) {
  const failed = results.filter((r) => !r.ok).length;
  const pending = results.filter((r) => r.ok && r.needs_user).length;
  const succeeded = results.length - failed;
  const state = succeeded === 0 ? "fail" : failed > 0 ? "partial" : pending > 0 ? "pending" : "ok";
  const title =
    state === "pending" ? t("title.pending") : t(`title.${isInstall ? "install" : "uninstall"}.${state}`);

  const notes = [];
  if (failed > 0) notes.push(t(succeeded === 0 ? "note.allfailed" : "note.somefailed"));
  if (pending > 0) notes.push(t("note.pending"));
  // Al quitar, «Kiba se quitó» solo cuando no falta ningún paso.
  if (succeeded > 0 && (isInstall || pending === 0)) notes.push(t(isInstall ? "note.install" : "note.uninstall"));

  const icon = $("done-icon");
  icon.innerHTML = svg(ICONS[state], 22);
  icon.className = "check check--" + state;
  $("done-title").textContent = title;
  $("done-note").textContent = notes.join(" ");
  // "Open dashboard" solo si algo quedó instalado.
  $("btn-dashboard").style.display = isInstall && succeeded > 0 ? "" : "none";
  // "Quitar otra vez" cuando hay que cerrar Claude Desktop para terminar de quitar Kiba.
  const mustRetry = !isInstall && results.some((r) => r.code === "desktop_close_first");
  $("btn-retry").style.display = mustRetry ? "" : "none";
  // La mascota celebra solo la instalación que salió bien entera.
  $("done-mascot").hidden = !(isInstall && state === "ok");
}

// Frase de un resultado: primero la propia del cliente (p. ej. cómo iniciar sesión
// en Claude Code), si no la general del código, y si el código es desconocido, el código.
function resultText(r) {
  const own = `result.${r.code}.${r.client_id}`;
  return t(has(own) ? own : `result.${r.code}`);
}

// En un error, el archivo y el mensaje del sistema van aparte, en letra chica.
function resultDetail(r, client) {
  if (r.ok) return "";
  const parts = [];
  if (client?.method === "config" && client.config_path) parts.push(client.config_path);
  if (r.detail) parts.push(r.detail);
  return parts.join(" — ");
}

function renderResults(results) {
  const list = $("result-list");
  list.innerHTML = "";
  for (const r of results) {
    const c = detectedClients.find((c) => c.id === r.client_id);
    const name = c?.name ?? (r.client_id === "credential" ? t("client.credential") : r.client_id);
    const li = document.createElement("li");
    // needs_user: el instalador hizo su parte y falta un paso en el cliente.
    const state = !r.ok ? "fail" : r.needs_user ? "pending" : "ok";
    const detail = resultDetail(r, c);
    li.className = "result " + state;
    li.innerHTML = `
      <span class="result-icon">${svg(ICONS[state])}</span>
      <span>
        <strong>${escapeHtml(name)}</strong> — ${escapeHtml(resultText(r))}
        ${detail ? `<span class="result-detail">${escapeHtml(detail)}</span>` : ""}
      </span>
    `;
    list.appendChild(li);
  }
}

// El botón muestra el idioma actual; su nombre accesible dice también a cuál cambia.
function renderLangButton() {
  const lang = getLang();
  $("lang-code").textContent = lang.toUpperCase();
  const label = `${t("lang.label")}: ${LANG_NAMES[lang]} → ${LANG_NAMES[nextLang()]}`;
  $("lang-btn").setAttribute("aria-label", label);
  $("lang-btn").title = label;
}

function changeLang(next) {
  setLang(next);
  applyStaticTexts();
  renderLangButton();
  renderPickTexts();
  renderClients();
  if (lastRun) renderDone();
  if ($("screen-installing").classList.contains("visible")) {
    $("installing-label").textContent = t(mode === "install" ? "installing" : "removing");
  }
}

document.addEventListener("DOMContentLoaded", () => {
  applyStaticTexts();
  renderPickTexts();
  renderLangButton();
  $("lang-btn").addEventListener("click", () => changeLang(nextLang()));
  $("btn-install").addEventListener("click", runAction);
  $("mode-switch").addEventListener("click", () => setMode(mode === "install" ? "uninstall" : "install"));
  $("btn-dashboard").addEventListener("click", () => openUrl(DASHBOARD_URL));
  $("btn-retry").addEventListener("click", runAction);
  $("btn-close").addEventListener("click", () => invoke("quit"));
  init();
});
