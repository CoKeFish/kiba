# Kiba Installer

A double-clickable app that installs the Kiba MCP server into Claude
Desktop, Cursor, and/or Claude Code — without the user ever opening a terminal.
It ships for Windows (`.exe`, `.msi`), macOS (one universal `.dmg` for Apple
Silicon and Intel) and Linux x86_64 (`.AppImage`, `.deb`, `.rpm`).

Solves the friction that today blocks non-technical users from giving their
LLM real capabilities: copying API keys, editing JSON configs, finding the
right path on their OS.

## What it does

1. Detects which MCP clients are installed: Claude Desktop (by its app and
   data folders), Cursor (`~/.cursor`) and Claude Code (`~/.claude.json`,
   `~/.claude` or the `claude` command). A client that isn't installed is shown
   as "Not installed" and can't be selected: the installer never creates config
   files for apps that aren't there.
2. Lets you pick which to install in. Clients with the current Kiba are shown
   as "Already installed"; an older Kiba is shown as "Update available".
3. Backs up your existing config (`*.json.bak`) before touching anything.
4. Surgically inserts the `mcpServers.kiba` block, preserving every
   other setting you had (Claude Desktop gets an extension instead, see below).
5. Shows what happened for each client, and the title says so too: done, one
   more step (marked with →), done with errors, or nothing installed. It
   closes with an "Open dashboard" button so the user lands at signup.
6. Uninstall removes Kiba from the selected clients. When no client is left
   that runs the local connector (the Claude Desktop extension or an old `npx`
   entry), it also deletes the saved sign-in at `~/.config/kiba/token.json`.
   The connection can still be revoked in the dashboard, under Credentials.

None of the clients needs Node.js on the computer:

- **Claude Code and Cursor** connect to Kiba's remote MCP server
  (`https://api.kiba.tools/mcp`) and sign in themselves the first time.
- **Claude Desktop** gets Kiba as a desktop extension (`kiba.mcpb`) that ships
  inside the installer. The installer opens it with Claude Desktop, which shows
  its own install window: the user clicks **Install** there, and Claude Desktop
  runs the extension with its built-in Node.js. An old `npx -y kiba-mcp` entry
  in `claude_desktop_config.json` is removed so Kiba doesn't load twice.

## Stack

- **Tauri 2** (Rust + WebView2 on Windows, WKWebView on macOS, WebKitGTK on
  Linux). Final binary ~3-5 MB.
- **Frontend**: vanilla HTML/CSS/JS, dark Solana palette, ~3 KB total.
- **Backend**: Rust commands (`detect_clients`, `install`, `uninstall`)
  invoked from JS via `@tauri-apps/api`.
- **Claude Desktop extension**: `src-tauri/resources/kiba.mcpb`, built from
  `packages/mcp-server` by `npm run mcpb` (runs automatically before `npm run
  dev` and `npm run build`). Its version is the `kiba-mcp` version.
- **No frameworks**, no build step for the frontend, no Node bundler.

## Languages

The installer speaks English, Spanish and Portuguese, like the dashboard and
the landing:

- **The app** (`src/i18n.js`): it opens in the system language (or
  English if it's none of the three), and the selector at the top right
  changes it; the choice is remembered. Static texts carry `data-i18n` keys.
- **Results** come from Rust as a stable `code` (`installed`, `desktop_confirm`,
  `invalid_json`…) plus the raw system error in `detail`. The UI turns the
  code into a sentence in the current language and shows the file and the
  system error below it, in small print. A new code needs a `result.<code>`
  entry in `i18n.js` (English at least; missing keys fall back to English).
- **The setup wizard** (NSIS): `bundle.windows.nsis.languages` in
  `tauri.conf.json`; NSIS picks the Windows language.

## Build prerequisites

1. **Rust** (any recent stable). Install via `winget install Rustlang.Rustup`
   on Windows.
2. **MSVC Build Tools** (Windows only): `winget install Microsoft.VisualStudio.2022.BuildTools --silent --override "--wait --quiet --add Microsoft.VisualStudio.Workload.VCTools"`
   On Linux (Debian/Ubuntu) instead: `sudo apt install libwebkit2gtk-4.1-dev
   build-essential curl wget file libxdo-dev libssl-dev
   libayatana-appindicator3-dev librsvg2-dev patchelf` (plus `rpm` to build the
   `.rpm`). Build on Ubuntu 22.04, as CI does, so the result runs on 22.04 and
   later.
   On macOS instead: the Xcode Command Line Tools (`xcode-select --install`)
   and, for the universal `.dmg`, both Rust targets:
   `rustup target add aarch64-apple-darwin x86_64-apple-darwin`.
3. **Node.js** ≥ 18 (for the Tauri CLI npm wrapper and to build the extension).
4. The connector's dependencies, from the repository root:
   `npm ci --workspace=kiba-mcp`.

After installing, verify:

```
rustc --version
cargo --version
node --version
```

## Build steps

From `packages/installer/`:

```
# 1. Install JS deps (Tauri CLI)
npm install

# 2. Generate icons (writes PNGs + .ico/.icns into src-tauri/icons/)
npx tauri icon app-icon.png

# 3. Dev mode (live-reload while iterating). Builds the extension first.
npm run dev

# 4. Production bundle (in src-tauri/target/release/bundle/)
npm run build -- --bundles nsis,msi            # Windows: .exe + .msi
npm run build -- --bundles deb,rpm,appimage    # Linux: .deb + .rpm + .AppImage
npm run build -- --bundles dmg --target universal-apple-darwin   # macOS: .dmg

# Rust tests (need the extension in src-tauri/resources/: run `npm run mcpb` once).
# CI runs them after the build, and a failing test stops the release.
cd src-tauri && cargo test
```

The bundles live at (`<version>` is the one in `tauri.conf.json`):

```
src-tauri/target/release/bundle/nsis/Kiba Installer_<version>_x64-setup.exe
src-tauri/target/release/bundle/msi/Kiba Installer_<version>_x64_en-US.msi
src-tauri/target/release/bundle/appimage/Kiba Installer_<version>_amd64.AppImage
src-tauri/target/release/bundle/deb/Kiba Installer_<version>_amd64.deb
src-tauri/target/release/bundle/rpm/Kiba Installer-<version>-1.x86_64.rpm
src-tauri/target/universal-apple-darwin/release/bundle/dmg/Kiba Installer_<version>_universal.dmg
```

CI publishes them with fixed names (`Kiba-Installer-x64-setup.exe`,
`Kiba-Installer-x86_64.AppImage`, `Kiba-Installer-amd64.deb`,
`Kiba-Installer-universal.dmg`…) so that `releases/latest/download/<name>`
always points to the latest one.

### macOS signing

CI signs the `.dmg` with a Developer ID and notarizes it when these repository
secrets exist: `APPLE_CERTIFICATE` (the `.p12`, base64), `APPLE_CERTIFICATE_PASSWORD`,
`APPLE_SIGNING_IDENTITY` and, for notarization, `APPLE_ID`, `APPLE_PASSWORD`
(an app-specific password) and `APPLE_TEAM_ID`. Without them it signs ad-hoc
(`APPLE_SIGNING_IDENTITY=-`): Apple Silicon refuses apps with no signature at
all, and macOS asks the user to allow the app once in **System Settings →
Privacy & Security → Open Anyway**.

## Regenerating the source icon

The source icon (`app-icon.png`, 1024×1024) is generated programmatically by
`gen-source-icon.mjs` — a Solana-green circle on black. To replace it with a
real logo, drop your own 1024×1024 PNG over `app-icon.png` and re-run
`npx tauri icon app-icon.png`.

## How Claude Desktop gets Kiba

1. Detection looks for Claude Desktop's data folders (see the table below) and
   reads `extensions-installations.json` there. Kiba counts as installed if an
   extension named `kiba` is registered, and as up to date if its version is
   the one bundled in this installer and there is no old `npx` entry left.
2. On install, the installer removes an old `kiba` entry from
   `claude_desktop_config.json` (with a `.json.bak` copy), then opens
   `kiba.mcpb`:
   - Windows, Microsoft Store version: `claude-desktop.exe <file>` (the
     package's execution alias in `%LOCALAPPDATA%\Microsoft\WindowsApps`).
     Tested on Claude Desktop 6.28899.6.0.
   - Windows, classic version (`%LOCALAPPDATA%\AnthropicClaude`): opens the
     file with the app associated to `.mcpb`. Not tested yet.
   - macOS: `open -a <Claude.app> <file>`, with `Claude.app` found in
     `/Applications` or `~/Applications`. Not tested yet.
   - Linux: Claude Desktop's beta (Ubuntu 22.04+, Debian 12+, from Anthropic's
     apt repository) installs the `claude-desktop` command and registers it for
     `application/vnd.anthropic.mcpb`; the installer runs
     `claude-desktop <file>`, as with the Microsoft Store alias. Tested on
     Claude Desktop 18.35363.2 (Ubuntu on WSL): the extension installs and
     runs with the built-in Node.js. Its `extensions-installations.json` keeps
     only the extension id; name and version are read from
     `Claude Extensions/<id>/manifest.json`.
3. The result says that one step is left: clicking **Install** in Claude
   Desktop.

Uninstall removes an old `npx` entry if there is one, and then the extension,
the way Claude Desktop does it: the Kiba entry in `extensions-installations.json`
(with a `.bak` copy), `Claude Extensions/<id>/` and
`Claude Extensions Settings/<id>.json`. It only does this with Claude Desktop
closed, because the running app keeps the registry in memory. If Claude Desktop
is open (found by the path of its program, since Claude Code is also
`claude.exe` on Windows), the result asks the user to quit it and shows a
**Remove again** button. Tested on Claude Desktop 18.35363.2 for Linux: after
removing those files with the app closed, it starts with no extensions and does
not write the entry back.

## How the JSON injection works

For Cursor and Claude Code, the installer:

1. Reads the existing JSON (or creates `{}` if missing).
2. Copies the file to `<path>.bak`.
3. Sets `mcpServers["kiba"]` to the entry for that client:

   | Client | Entry |
   |---|---|
   | Claude Code | `{ "type": "http", "url": "https://api.kiba.tools/mcp" }` |
   | Cursor | `{ "url": "https://api.kiba.tools/mcp" }` |

   An older `npx` entry in Claude Code or Cursor is replaced by the remote one
   when you install again.
4. Writes back, pretty-printed (2-space indent).

It does NOT touch any other key in the file. If `mcpServers` already exists,
only the `kiba` entry inside it is overwritten.

## Paths inspected

| Client | Windows | macOS | Linux |
|---|---|---|---|
| Claude Desktop (data folders) | `%APPDATA%\Claude`, `%LOCALAPPDATA%\Claude-Data\claude_*` (Microsoft Store), `%LOCALAPPDATA%\Packages\Claude_*\LocalCache\Roaming\Claude` | `~/Library/Application Support/Claude` | `$XDG_CONFIG_HOME/Claude` (default `~/.config/Claude`) |
| Cursor | `%USERPROFILE%\.cursor\mcp.json` | `~/.cursor/mcp.json` | `~/.cursor/mcp.json` |
| Claude Code (CLI) | `%USERPROFILE%\.claude.json` | `~/.claude.json` | `~/.claude.json` |
