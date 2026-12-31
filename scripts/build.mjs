import { build } from 'esbuild';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

process.chdir(fileURLToPath(new URL('../', import.meta.url)));
const manifest = JSON.parse(await readFile('orca-plugin.template.json', 'utf8'));
const pkg = JSON.parse(await readFile('package.json', 'utf8'));
manifest.version = pkg.version;
const server = manifest.contributes.mcpServers[0];
// Orca starts a stdio server in the agent's cwd, not the plugin folder.
server.command = process.execPath;
server.args = [resolve('dist/server.mjs')];
const cli = process.env.ORCA_CLI_COMMAND || (process.env.ORCA_DEV_REPO_ROOT ? 'orca-dev' : process.platform === 'linux' ? 'orca-ide' : 'orca');
const opts = { bundle: true, format: 'esm', target: 'node20', platform: 'node',
  define: { 'process.env.ORCA_GIT_CLI': JSON.stringify(cli) },
  banner: {js:"import { createRequire as __makeRequire } from 'node:module'; const require = __makeRequire(import.meta.url);"} };
await mkdir('dist', {recursive:true});
await Promise.all([
  build({...opts, entryPoints:['src/orca/worker.ts'], outfile:'dist/worker.mjs'}),
  build({...opts, entryPoints:['src/server/index.ts'], outfile:'dist/server.mjs'}),
  build({ entryPoints:['src/ui/main.tsx'], bundle:true, format:'esm', platform:'browser',
    target:'chrome120', minify:true, outfile:'dist/panel.js', jsx:'automatic', legalComments:'eof' }),
  copyFile('src/ui/app.html','dist/app.html'),
  // Orca uses the entry path to select the frame bridge. Sharing this path
  // would make the sidebar wait for an editor document it never receives.
  copyFile('src/ui/app.html','dist/workspace.html'),
  copyFile('LICENSE','dist/LICENSE')
]);
await writeFile('dist/orca-plugin.json', JSON.stringify(manifest,null,2)+'\n');
console.log('Orca Git ' + pkg.version + ' built in dist/');
