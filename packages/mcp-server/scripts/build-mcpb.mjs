// Arma la extensión de escritorio de Claude (`kiba.mcpb`) a partir de kiba-mcp.
//
// Una extensión `.mcpb` es un zip con un `manifest.json` y el programa. Claude
// Desktop la instala con un clic y la ejecuta con el Node que trae incluido, así
// que el usuario no necesita instalar Node.js.
//
// Uso: node scripts/build-mcpb.mjs [ruta de salida]   (por omisión dist/kiba.mcpb)
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const pkgDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
const out = resolve(process.argv[2] ?? join(pkgDir, 'dist', 'kiba.mcpb'));
const stage = join(pkgDir, 'build', 'mcpb');

rmSync(stage, { recursive: true, force: true });
mkdirSync(join(stage, 'server'), { recursive: true });
mkdirSync(dirname(out), { recursive: true });

// Un solo archivo con todas las dependencias: la extensión no trae node_modules.
await build({
  entryPoints: [join(pkgDir, 'src', 'index.ts')],
  outfile: join(stage, 'server', 'index.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  legalComments: 'none',
  logLevel: 'warning',
  // Algunas dependencias son ESM y leen import.meta.url, que no existe en CommonJS.
  banner: { js: "const __importMetaUrl=require('url').pathToFileURL(__filename).href;" },
  define: { 'import.meta.url': '__importMetaUrl' },
});

copyFileSync(join(pkgDir, 'mcpb', 'icon.png'), join(stage, 'icon.png'));

const manifest = {
  manifest_version: '0.3',
  name: 'kiba',
  display_name: 'Kiba',
  version: pkg.version,
  description: 'Find, compare and pay for specialized services from your AI assistant.',
  author: { name: 'Kiba', url: 'https://kiba.tools' },
  homepage: 'https://kiba.tools',
  repository: { type: 'git', url: 'https://github.com/CoKeFish/kiba' },
  icon: 'icon.png',
  server: {
    type: 'node',
    entry_point: 'server/index.cjs',
    mcp_config: {
      command: 'node',
      args: ['${__dirname}/server/index.cjs'],
      env: { KIBA_URL: 'https://api.kiba.tools' },
    },
  },
  tools_generated: true,
  license: 'MIT',
  compatibility: {
    platforms: ['darwin', 'win32', 'linux'],
    runtimes: { node: '>=18.0.0' },
  },
};
writeFileSync(join(stage, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');

// `mcpb pack` valida el manifest y arma el zip.
// El paquete no exporta su package.json: se sube desde su entrada hasta su carpeta.
const require = createRequire(import.meta.url);
let mcpbDir = dirname(require.resolve('@anthropic-ai/mcpb'));
while (!existsSync(join(mcpbDir, 'package.json'))) mcpbDir = dirname(mcpbDir);
const mcpbCli = join(mcpbDir, 'dist', 'cli', 'cli.js');
execFileSync(process.execPath, [mcpbCli, 'pack', stage, out], { stdio: 'inherit' });
console.log(`kiba.mcpb ${pkg.version} -> ${out}`);
