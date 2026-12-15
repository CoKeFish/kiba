// Instalador de un clic de Kiba (Claude Desktop, Cursor y Claude Code), publicado en
// los releases del repo con nombres fijos.
export type InstallerOs = "windows" | "macos" | "linux";

export const INSTALLERS: Record<InstallerOs, { label: string; file: string }> = {
  windows: { label: "Windows", file: "Kiba-Installer-x64-setup.exe" },
  macos: { label: "macOS", file: "Kiba-Installer-universal.dmg" },
  linux: { label: "Linux", file: "Kiba-Installer-x86_64.AppImage" },
};

export const INSTALLER_OS = Object.keys(INSTALLERS) as InstallerOs[];

export function installerUrl(os: InstallerOs): string {
  return `https://github.com/CoKeFish/kiba/releases/latest/download/${INSTALLERS[os].file}`;
}

/** Guía paso a paso de cada sistema en docs.kiba.tools (español sin prefijo). */
export function installerGuideUrl(os: InstallerOs, lang: string): string {
  const prefix = lang === "es" ? "" : `${lang}/`;
  return `https://docs.kiba.tools/${prefix}conecta-tu-asistente/instalador-${os}`;
}
