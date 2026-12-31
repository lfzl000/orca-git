import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mkdtempSync, mkdirSync, readFileSync, copyFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';

const manifest = JSON.parse(readFileSync('orca-plugin.json', 'utf8'));

it('ships both Orca entries and a portable, publisher-specific worker', () => {
  expect(manifest.version).toBe(JSON.parse(readFileSync('package.json','utf8')).version);
  const worker = readFileSync(manifest.main, 'utf8');
  expect(worker).toContain('lfzl000.git-sessions');
  expect(JSON.stringify(manifest) + worker).not.toContain(process.cwd());
  const panel = manifest.contributes.panels[0].entry;
  const editor = manifest.contributes.customEditors[0].entry;
  expect(panel).not.toBe(editor);
  for (const entry of [panel, editor]) {
    expect(readFileSync(entry, 'utf8')).toContain('./panel.js');
  }
});

it('starts the store MCP server in an unrelated workspace with no local dependencies', async () => {
  const data = mkdtempSync(join(tmpdir(), 'Orca Git 发布 '));
  const root = join(data, 'plugins', 'lfzl000.git-sessions');
  const hash = 'a'.repeat(64);
  const client = new Client({ name:'store-test', version:'1' });
  try {
    mkdirSync(join(root, hash, 'plugin'), {recursive:true});
    writeFileSync(join(root,'current'), hash);
    copyFileSync('plugin/server.mjs', join(root, hash, 'plugin','server.mjs'));
    const server = manifest.contributes.mcpServers[0];
    await client.connect(new StdioClientTransport({
      ...server, cwd:data, env:{PATH:process.env.PATH!, HOME:data, ORCA_USER_DATA_PATH:data},
    }));
    expect(client.getServerVersion()?.version).toBe(manifest.version);
    expect((await client.listTools()).tools.map(tool => tool.name)).toContain('git_session_preview');
  } finally {
    await client.close();
    rmSync(data, {recursive:true, force:true});
  }
});
