// Tauri APIs are exposed on `window.__TAURI__` when running inside the Tauri shell.
// Use the bundled JS API for `invoke` and the opener plugin for opening URLs.
const { invoke } = window.__TAURI__.core;
const { openUrl } = window.__TAURI__.opener;

const DASHBOARD_URL = "https://app.kiba.tools";

let detectedClients = [];
let selectedIds = new Set();
let mode = "install"; // "install" | "uninstall"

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

    let tagHtml;
    if (mode === "install") {
      tagHtml = outdated
        ? '<span class="tag detected">Update available</span>'
        : c.already_installed
        ? '<span class="tag installed">Already installed</span>'
        : c.exists
        ? '<span class="tag detected">Detected</span>'
        : '<span class="tag notfound">Not installed</span>';
    } else {
      tagHtml = c.already_installed
        ? '<span class="tag installed">Installed</span>'
        : '<span class="tag notfound">Not installed</span>';
    }

    li.innerHTML = `
      <input type="checkbox" ${selectable ? "" : "disabled"} />
      <div class="client-meta">
        <div class="client-name">${escapeHtml(c.name)}</div>
        <div class="client-status">${escapeHtml(clientDetail(c))}</div>
      </div>
      ${tagHtml}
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
    : mode === "uninstall"
    ? "Kiba isn't installed in any of these clients."
    : noClient
    ? "None of these clients is installed. Install Claude Desktop, Cursor or Claude Code first, then reopen this installer."
    : "Kiba is already installed and up to date in every client.";
  hint.hidden = anySelectable;
}

// Claude Desktop recibe Kiba como extensión; los demás, como entrada en su archivo.
function clientDetail(c) {
  return c.method === "extension" ? "Desktop extension (kiba.mcpb)" : c.config_path;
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
  const verb = mode === "install" ? "Install" : "Remove";
  btn.textContent = n > 0 ? `${verb} (${n})` : verb;
}

function setMode(m) {
  if (mode === m) return;
  mode = m;
  selectedIds.clear();
  $("mode-install").classList.toggle("active", m === "install");
  $("mode-uninstall").classList.toggle("active", m === "uninstall");
  $("pick-title").textContent =
    m === "install" ? "Where do you want to install?" : "Where do you want to remove Kiba?";
  $("pick-sub").textContent =
    m === "install"
      ? "We'll add Kiba to the MCP config of each selected client. Existing settings are backed up automatically."
      : "We'll remove the Kiba entry from each selected client. Your other MCP servers are kept.";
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
  $("installing-label").textContent = isInstall ? "Installing…" : "Removing…";
  showScreen("installing");
  const ids = Array.from(selectedIds);
  const results = await invoke(isInstall ? "install" : "uninstall", { clientIds: ids });
  renderResults(results);
  renderSummary(isInstall, results.filter((r) => r.client_id !== "credential"));
  showScreen("done");
}

// El título y la nota dicen lo que de verdad pasó: todo bien, pasos pendientes o errores.
function renderSummary(isInstall, results) {
  const failed = results.filter((r) => !r.ok).length;
  const pending = results.filter((r) => r.ok && r.needs_user).length;
  const succeeded = results.length - failed;
  const state = succeeded === 0 ? "fail" : failed > 0 ? "partial" : pending > 0 ? "pending" : "ok";
  const title = {
    fail: isInstall ? "Nothing was installed" : "Nothing was removed",
    partial: isInstall ? "Installed, with errors" : "Removed, with errors",
    pending: "One more step",
    ok: isInstall ? "Done" : "Removed",
  }[state];

  const notes = [];
  if (failed > 0) notes.push(succeeded === 0 ? "See the error for each client above." : "Some clients failed: see the error above.");
  if (pending > 0) notes.push("Finish the steps marked with → in each client.");
  if (succeeded > 0) {
    notes.push(
      isInstall
        ? "Restart your client to load Kiba's tools. The first time you use one, your browser opens to sign in to Kiba."
        : "Restart the clients to drop Kiba's tools."
    );
  }

  const icon = $("done-icon");
  icon.textContent = { ok: "✓", pending: "→", partial: "!", fail: "✗" }[state];
  icon.className = "check check--" + state;
  $("done-title").textContent = title;
  $("done-note").textContent = notes.join(" ");
  // "Open dashboard" solo si algo quedó instalado.
  $("btn-dashboard").style.display = isInstall && succeeded > 0 ? "" : "none";
}

function renderResults(results) {
  const list = $("result-list");
  list.innerHTML = "";
  for (const r of results) {
    const c = detectedClients.find((c) => c.id === r.client_id);
    const name = c?.name ?? (r.client_id === "credential" ? "Kiba sign-in" : r.client_id);
    const li = document.createElement("li");
    // needs_user: el instalador hizo su parte y falta un paso en el cliente.
    const state = !r.ok ? "fail" : r.needs_user ? "pending" : "ok";
    li.className = "result " + state;
    li.innerHTML = `
      <span class="result-icon">${{ ok: "✓", fail: "✗", pending: "→" }[state]}</span>
      <span><strong>${escapeHtml(name)}</strong> — ${escapeHtml(r.message)}</span>
    `;
    list.appendChild(li);
  }
}

document.addEventListener("DOMContentLoaded", () => {
  $("btn-install").addEventListener("click", runAction);
  $("mode-install").addEventListener("click", () => setMode("install"));
  $("mode-uninstall").addEventListener("click", () => setMode("uninstall"));
  $("btn-dashboard").addEventListener("click", () => openUrl(DASHBOARD_URL));
  $("btn-close").addEventListener("click", () => window.close());
  init();
});
