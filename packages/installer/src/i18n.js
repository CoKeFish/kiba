// Textos del instalador en inglés, español y portugués (los mismos idiomas que el
// panel y la landing). El idioma sale de la elección guardada o, si no hay, del
// idioma del sistema; si no es ninguno de los tres, inglés.
//
// Los resultados que devuelve Rust traen un `code` estable (installed,
// desktop_confirm, invalid_json…): aquí se convierte en la frase de cada idioma.

const STORAGE_KEY = "kiba_lang";
export const LANGS = ["en", "es", "pt"];

const STRINGS = {
  en: {
    "lang.label": "Language",
    loading: "Detecting installed clients…",
    "mode.install": "Install",
    "mode.uninstall": "Uninstall",
    "mode.to_uninstall": "Uninstall Kiba",
    "mode.to_install": "Back to install",
    "pick.title.install": "Where do you want to install Kiba?",
    "pick.title.uninstall": "Where do you want to remove Kiba?",
    "pick.sub.install": "We'll add Kiba to each client you select. Your settings are backed up first.",
    "pick.sub.uninstall": "We'll remove Kiba from each client you select. Your other MCP servers are kept.",
    "btn.install": "Install",
    "btn.remove": "Remove",
    "btn.count": "{verb} ({n})",
    "btn.dashboard": "Open dashboard",
    "btn.close": "Close",
    "btn.retry_remove": "Remove again",
    installing: "Installing…",
    removing: "Removing…",
    "tag.update": "Update available",
    "tag.already": "Already installed",
    "tag.detected": "Detected",
    "tag.missing": "Not installed",
    "tag.installed": "Installed",
    "client.extension": "Desktop extension (kiba.mcpb)",
    "client.credential": "Kiba sign-in",
    "empty.uninstall": "Kiba isn't installed in any of these clients.",
    "empty.noclient": "None of these clients is installed. Install Claude Desktop, Cursor or Claude Code first, then reopen this installer.",
    "empty.uptodate": "Kiba is already installed and up to date in every client.",
    "title.install.fail": "Nothing was installed",
    "title.install.partial": "Installed, with errors",
    "title.install.ok": "Done",
    "title.uninstall.fail": "Nothing was removed",
    "title.uninstall.partial": "Removed, with errors",
    "title.uninstall.ok": "Removed",
    "title.pending": "One more step",
    "note.allfailed": "See the error for each client above.",
    "note.somefailed": "Some clients failed: see the error above.",
    "note.pending": "Finish the steps marked with → in each client.",
    "note.install": "Restart your clients to load Kiba. The first time, each one asks you to sign in to Kiba in your browser. You can close this window.",
    "note.uninstall": "Kiba was removed. Restart the clients that were open so they stop loading it. You can close this window.",
    "result.installed": "Installed",
    "result.installed.claude-code": "Installed. Restart Claude Code and type /mcp to sign in to Kiba.",
    "result.installed.cursor": "Installed. Restart Cursor, then click Authenticate next to kiba in its MCP settings.",
    "result.removed": "Removed",
    "result.not_configured": "Kiba wasn't set up here",
    "result.desktop_confirm": "Claude Desktop opened the Kiba extension. Confirm the install there to finish.",
    "result.desktop_close_first": "Claude Desktop is open. Quit it completely (on a Mac, Claude → Quit Claude) and click Remove again.",
    "result.credential_deleted": "Deleted the saved Kiba sign-in",
    "result.not_installed": "Not installed on this computer",
    "result.read_failed": "Couldn't read its settings file.",
    "result.invalid_json": "Its settings file has an error, so it wasn't changed. Fix or delete the file and try again.",
    "result.bad_structure": "Its settings file isn't in the expected format, so it wasn't changed.",
    "result.backup_failed": "Couldn't back up its settings file, so nothing was changed.",
    "result.write_failed": "Couldn't save its settings file.",
    "result.open_failed": "Couldn't open Claude Desktop. Add kiba.mcpb by hand in Settings → Extensions.",
    "result.extension_missing": "This installer is missing the Kiba extension. Download the installer again.",
    "result.unknown_client": "This client wasn't found. Reopen the installer.",
    "result.credential_delete_failed": "Couldn't delete the saved Kiba sign-in.",
  },
  es: {
    "lang.label": "Idioma",
    loading: "Buscando los clientes instalados…",
    "mode.install": "Instalar",
    "mode.uninstall": "Desinstalar",
    "mode.to_uninstall": "Desinstalar Kiba",
    "mode.to_install": "Volver a instalar",
    "pick.title.install": "¿Dónde quieres instalar Kiba?",
    "pick.title.uninstall": "¿De dónde quieres quitar Kiba?",
    "pick.sub.install": "Añadiremos Kiba a cada cliente que marques. Antes hacemos una copia de tu configuración.",
    "pick.sub.uninstall": "Quitaremos Kiba de cada cliente que marques. Tus otros servidores MCP se conservan.",
    "btn.install": "Instalar",
    "btn.remove": "Quitar",
    "btn.count": "{verb} ({n})",
    "btn.dashboard": "Abrir el panel",
    "btn.close": "Cerrar",
    "btn.retry_remove": "Quitar otra vez",
    installing: "Instalando…",
    removing: "Quitando…",
    "tag.update": "Actualización disponible",
    "tag.already": "Ya instalado",
    "tag.detected": "Detectado",
    "tag.missing": "No instalado",
    "tag.installed": "Instalado",
    "client.extension": "Extensión de escritorio (kiba.mcpb)",
    "client.credential": "Sesión de Kiba",
    "empty.uninstall": "Kiba no está instalado en ninguno de estos clientes.",
    "empty.noclient": "Ninguno de estos clientes está instalado. Instala Claude Desktop, Cursor o Claude Code y vuelve a abrir este instalador.",
    "empty.uptodate": "Kiba ya está instalado y al día en todos los clientes.",
    "title.install.fail": "No se instaló nada",
    "title.install.partial": "Instalado, con errores",
    "title.install.ok": "Listo",
    "title.uninstall.fail": "No se quitó nada",
    "title.uninstall.partial": "Quitado, con errores",
    "title.uninstall.ok": "Quitado",
    "title.pending": "Falta un paso",
    "note.allfailed": "Arriba está el error de cada cliente.",
    "note.somefailed": "Algunos clientes fallaron: arriba está el error.",
    "note.pending": "Termina los pasos marcados con → en cada cliente.",
    "note.install": "Reinicia tus clientes para cargar Kiba. La primera vez, cada uno te pide iniciar sesión en Kiba en el navegador. Ya puedes cerrar esta ventana.",
    "note.uninstall": "Kiba se quitó. Reinicia los clientes que estaban abiertos para que dejen de cargarlo. Ya puedes cerrar esta ventana.",
    "result.installed": "Instalado",
    "result.installed.claude-code": "Instalado. Reinicia Claude Code y escribe /mcp para iniciar sesión en Kiba.",
    "result.installed.cursor": "Instalado. Reinicia Cursor y, en sus ajustes de MCP, pulsa Authenticate junto a kiba.",
    "result.removed": "Quitado",
    "result.not_configured": "Kiba no estaba configurado aquí",
    "result.desktop_confirm": "Claude Desktop abrió la extensión de Kiba. Confirma la instalación ahí para terminar.",
    "result.desktop_close_first": "Claude Desktop está abierto. Ciérralo del todo (en Mac, Claude → Salir de Claude) y pulsa Quitar otra vez.",
    "result.credential_deleted": "Se borró la sesión de Kiba guardada",
    "result.not_installed": "No está instalado en este equipo",
    "result.read_failed": "No se pudo leer su archivo de configuración.",
    "result.invalid_json": "Su archivo de configuración tiene un error, así que no se tocó. Corrígelo o bórralo y vuelve a intentarlo.",
    "result.bad_structure": "Su archivo de configuración no tiene el formato esperado, así que no se tocó.",
    "result.backup_failed": "No se pudo copiar su archivo de configuración, así que no se cambió nada.",
    "result.write_failed": "No se pudo guardar su archivo de configuración.",
    "result.open_failed": "No se pudo abrir Claude Desktop. Agrega kiba.mcpb a mano en Settings → Extensions.",
    "result.extension_missing": "A este instalador le falta la extensión de Kiba. Descarga el instalador otra vez.",
    "result.unknown_client": "No se encontró este cliente. Vuelve a abrir el instalador.",
    "result.credential_delete_failed": "No se pudo borrar la sesión de Kiba guardada.",
  },
  pt: {
    "lang.label": "Idioma",
    loading: "Procurando os clientes instalados…",
    "mode.install": "Instalar",
    "mode.uninstall": "Desinstalar",
    "mode.to_uninstall": "Desinstalar o Kiba",
    "mode.to_install": "Voltar a instalar",
    "pick.title.install": "Onde você quer instalar o Kiba?",
    "pick.title.uninstall": "De onde você quer remover o Kiba?",
    "pick.sub.install": "Vamos adicionar o Kiba a cada cliente que você marcar. Antes fazemos uma cópia da sua configuração.",
    "pick.sub.uninstall": "Vamos remover o Kiba de cada cliente que você marcar. Seus outros servidores MCP são mantidos.",
    "btn.install": "Instalar",
    "btn.remove": "Remover",
    "btn.count": "{verb} ({n})",
    "btn.dashboard": "Abrir o painel",
    "btn.close": "Fechar",
    "btn.retry_remove": "Remover de novo",
    installing: "Instalando…",
    removing: "Removendo…",
    "tag.update": "Atualização disponível",
    "tag.already": "Já instalado",
    "tag.detected": "Detectado",
    "tag.missing": "Não instalado",
    "tag.installed": "Instalado",
    "client.extension": "Extensão de desktop (kiba.mcpb)",
    "client.credential": "Login do Kiba",
    "empty.uninstall": "O Kiba não está instalado em nenhum destes clientes.",
    "empty.noclient": "Nenhum destes clientes está instalado. Instale o Claude Desktop, o Cursor ou o Claude Code e abra este instalador de novo.",
    "empty.uptodate": "O Kiba já está instalado e atualizado em todos os clientes.",
    "title.install.fail": "Nada foi instalado",
    "title.install.partial": "Instalado, com erros",
    "title.install.ok": "Pronto",
    "title.uninstall.fail": "Nada foi removido",
    "title.uninstall.partial": "Removido, com erros",
    "title.uninstall.ok": "Removido",
    "title.pending": "Falta um passo",
    "note.allfailed": "Veja acima o erro de cada cliente.",
    "note.somefailed": "Alguns clientes falharam: veja o erro acima.",
    "note.pending": "Conclua os passos marcados com → em cada cliente.",
    "note.install": "Reinicie seus clientes para carregar o Kiba. Na primeira vez, cada um pede que você entre no Kiba pelo navegador. Você já pode fechar esta janela.",
    "note.uninstall": "O Kiba foi removido. Reinicie os clientes que estavam abertos para que parem de carregá-lo. Você já pode fechar esta janela.",
    "result.installed": "Instalado",
    "result.installed.claude-code": "Instalado. Reinicie o Claude Code e digite /mcp para entrar no Kiba.",
    "result.installed.cursor": "Instalado. Reinicie o Cursor e, nas configurações de MCP, clique em Authenticate ao lado de kiba.",
    "result.removed": "Removido",
    "result.not_configured": "O Kiba não estava configurado aqui",
    "result.desktop_confirm": "O Claude Desktop abriu a extensão do Kiba. Confirme a instalação lá para concluir.",
    "result.desktop_close_first": "O Claude Desktop está aberto. Feche-o por completo (no Mac, Claude → Sair do Claude) e clique em Remover de novo.",
    "result.credential_deleted": "O login do Kiba salvo foi apagado",
    "result.not_installed": "Não está instalado neste computador",
    "result.read_failed": "Não foi possível ler o arquivo de configuração.",
    "result.invalid_json": "O arquivo de configuração tem um erro, por isso não foi alterado. Corrija ou apague o arquivo e tente de novo.",
    "result.bad_structure": "O arquivo de configuração não está no formato esperado, por isso não foi alterado.",
    "result.backup_failed": "Não foi possível copiar o arquivo de configuração, por isso nada foi alterado.",
    "result.write_failed": "Não foi possível salvar o arquivo de configuração.",
    "result.open_failed": "Não foi possível abrir o Claude Desktop. Adicione kiba.mcpb manualmente em Settings → Extensions.",
    "result.extension_missing": "Falta a extensão do Kiba neste instalador. Baixe o instalador de novo.",
    "result.unknown_client": "Este cliente não foi encontrado. Abra o instalador de novo.",
    "result.credential_delete_failed": "Não foi possível apagar o login do Kiba salvo.",
  },
};

function pickInitialLang() {
  const saved = localStorage.getItem(STORAGE_KEY);
  if (LANGS.includes(saved)) return saved;
  for (const tag of navigator.languages ?? [navigator.language]) {
    const base = String(tag).toLowerCase().split("-")[0];
    if (LANGS.includes(base)) return base;
  }
  return "en";
}

let lang = pickInitialLang();

export function getLang() {
  return lang;
}

export function setLang(next) {
  if (!LANGS.includes(next)) return;
  lang = next;
  localStorage.setItem(STORAGE_KEY, next);
}

/** Texto de `key` en el idioma actual; si falta, el inglés; si tampoco, la clave. */
export function t(key, vars = {}) {
  const text = STRINGS[lang][key] ?? STRINGS.en[key] ?? key;
  return text.replace(/\{(\w+)\}/g, (_, name) => (name in vars ? String(vars[name]) : `{${name}}`));
}

/** ¿Existe la clave en inglés? (para elegir entre un texto por cliente y el general). */
export function has(key) {
  return key in STRINGS.en;
}

/** Pone los textos fijos del HTML: cada elemento con `data-i18n` recibe su texto. */
export function applyStaticTexts(root = document) {
  document.documentElement.lang = lang;
  root.querySelectorAll("[data-i18n]").forEach((el) => {
    el.textContent = t(el.dataset.i18n);
  });
  root.querySelectorAll("[data-i18n-aria]").forEach((el) => {
    el.setAttribute("aria-label", t(el.dataset.i18nAria));
  });
}
