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
        ? ["detected", "tag.update"]
        : c.already_installed
        ? ["installed", "tag.already"]
        : c.exists
        ? ["detected", "tag.detected"]
        : ["notfound", "tag.missing"];
    } else {
      tag = c.already_installed ? ["installed", "tag.installed"] : ["notfound", "tag.missing"];
    }

    li.innerHTML = `
      <input type="checkbox" ${selectable ? "" : "disabled"} ${selectedIds.has(c.id) ? "checked" : ""} />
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
  $("mode-install").classList.toggle("active", mode === "install");
  $("mode-uninstall").classList.toggle("active", mode === "uninstall");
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
  icon.textContent = { ok: "✓", pending: "→", partial: "!", fail: "✗" }[state];
  icon.className = "check check--" + state;
  $("done-title").textContent = title;
  $("done-note").textContent = notes.join(" ");
  // "Open dashboard" solo si algo quedó instalado.
  $("btn-dashboard").style.display = isInstall && succeeded > 0 ? "" : "none";
  // "Quitar otra vez" cuando hay que cerrar Claude Desktop para terminar de quitar Kiba.
  const mustRetry = !isInstall && results.some((r) => r.code === "desktop_close_first");
  $("btn-retry").style.display = mustRetry ? "" : "none";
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
      <span class="result-icon">${{ ok: "✓", fail: "✗", pending: "→" }[state]}</span>
      <span>
        <strong>${escapeHtml(name)}</strong> — ${escapeHtml(resultText(r))}
        ${detail ? `<span class="result-detail">${escapeHtml(detail)}</span>` : ""}
      </span>
    `;
    list.appendChild(li);
  }
}

function changeLang(next) {
  setLang(next);
  applyStaticTexts();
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
  const select = $("lang-select");
  select.value = getLang();
  select.addEventListener("change", (e) => changeLang(e.target.value));
  $("btn-install").addEventListener("click", runAction);
  $("mode-install").addEventListener("click", () => setMode("install"));
  $("mode-uninstall").addEventListener("click", () => setMode("uninstall"));
  $("btn-dashboard").addEventListener("click", () => openUrl(DASHBOARD_URL));
  $("btn-retry").addEventListener("click", runAction);
  $("btn-close").addEventListener("click", () => invoke("quit"));
  init();
});
