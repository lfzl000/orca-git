import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

process.chdir(fileURLToPath(new URL('../', import.meta.url)));
const store = process.argv.includes('--store');
const out = store ? 'plugin' : 'dist';
const manifest = JSON.parse(await readFile('orca-plugin.template.json', 'utf8'));
const pkg = JSON.parse(await readFile('package.json', 'utf8'));
manifest.version = pkg.version;
const server = manifest.contributes.mcpServers[0];
const cli = process.env.ORCA_CLI_COMMAND || (process.env.ORCA_DEV_REPO_ROOT ? 'orca-dev' : process.platform === 'linux' ? 'orca-ide' : 'orca');
const opts = { bundle: true, format: 'esm', target: 'node20', platform: 'node',
  define: {
    'process.env.ORCA_GIT_PLUGIN_KEY': JSON.stringify((store ? 'lfzl000.' : 'local.') + manifest.id),
    'process.env.ORCA_GIT_VERSION': JSON.stringify(pkg.version),
    ...(!store && { 'process.env.ORCA_GIT_CLI': JSON.stringify(cli) }),
  },
  banner: {js:"import { createRequire as __makeRequire } from 'node:module'; const require = __makeRequire(import.meta.url);"} };
await mkdir(out, {recursive:true});
const results = await Promise.all([
  build({...opts, metafile:store, entryPoints:['src/orca/worker.ts'], outfile:out+'/worker.mjs'}),
  build({...opts, metafile:store, entryPoints:['src/server/index.ts'], outfile:out+'/server.mjs'}),
  build({ entryPoints:['src/ui/main.tsx'], bundle:true, format:'esm', platform:'browser',
    target:'chrome120', minify:true, metafile:store, outfile:out+'/panel.js', jsx:'automatic', legalComments:'eof' }),
  copyFile('src/ui/app.html',out+'/app.html'),
  // Different entry paths let Orca distinguish the sidebar and editor bridges.
  copyFile('src/ui/app.html',out+'/workspace.html'),
]);
if (store) {
  manifest.repository = 'https://github.com/lfzl000/orca-git';
  manifest.author = {name:'lfzl000', url:'https://github.com/lfzl000'};
  manifest.icon = 'assets/icon.png';
  manifest.cover = {path:'assets/cover.png', alt:'Orca Git — review diffs and commit by session'};
  manifest.screenshots = [
    {path:'assets/changes.png', alt:'Session changes and line diff', caption:'Review changes grouped by session before committing.'},
    {path:'assets/history.png', alt:'Branches and commit history', caption:'Explore branches, the commit graph and file changes side by side.'},
  ];
  manifest.main = 'plugin/worker.mjs';
  for (const entry of [...manifest.contributes.panels, ...manifest.contributes.customEditors]) {
    entry.entry = 'plugin/' + entry.entry;
  }
  // Preserve escaped Git separators as text in the release files.
  for (const name of ['worker.mjs','server.mjs']) {
    const file = out + '/' + name;
    const source = await readFile(file,'utf8');
    await writeFile(file, source.replace(/[\x1e\x1f]/g, ch => '\\x' + ch.charCodeAt(0).toString(16)));
  }
  const digest = createHash('sha256').update(await readFile(out+'/server.mjs')).digest('hex');
  const launcher = (await readFile('scripts/store-mcp.mjs','utf8')).split('\n')
    .map(line => line.trim()).filter(line => line && !line.startsWith('//')).join(' ');
  server.args = ['--input-type=module', '--eval', launcher.replace('SERVER_SHA256', digest)];
  const packages = new Set();
  for (const result of results) {
    for (const input of Object.keys(result?.metafile?.inputs ?? {})) {
      const dep = input.match(/^node_modules\/((?:@[^/]+\/)?[^/]+)\//);
      if (dep) packages.add(dep[1]);
    }
  }
  const notices = await Promise.all([...packages].sort().map(async name =>
    name + '\n\n' + (await readFile('node_modules/'+name+'/LICENSE', 'utf8')).trim()));
  await writeFile(out+'/THIRD_PARTY_LICENSES.txt', notices.join('\n\n---\n\n')+'\n');
} else {
  server.command = process.execPath;
  server.args = [resolve('dist/server.mjs')];
  await copyFile('LICENSE','dist/LICENSE');
}
await writeFile(store ? 'orca-plugin.json' : 'dist/orca-plugin.json', JSON.stringify(manifest,null,2)+'\n');
console.log('Orca Git ' + pkg.version + ' built in ' + out + '/');
