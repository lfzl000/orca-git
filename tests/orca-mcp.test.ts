import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runGit } from '../src/shared/git.js';
import { PluginStore } from '../src/shared/store.js';
import { handleToolCall } from '../src/server/tools.js';
import { scopeStamp } from '../src/orca/scope.js';

describe('Orca Git installed interface', {timeout: 20_000}, () => {
  let root: string;
  let repo: string;
  let store: PluginStore;
  const git = async (...args:string[]) => (await runGit(repo,args)).stdout;
  const write = (text: string) => fs.writeFileSync(path.join(repo,'story.txt'),text);
  beforeEach(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'orca-mcp-')));
    repo = path.join(root,'repo');
    fs.mkdirSync(repo);
    store = new PluginStore(path.join(root,'store'));
    await git('init','-b','main');
    await git('config','user.name','Test');
    await git('config','user.email','test@example.com');
    await git('config','commit.gpgsign','false');
    await git('config','core.hooksPath',path.join(root,'empty-hooks'));
    write('a\nb\nc\n');
    await git('add','--','story.txt');
    await git('commit','-m','initial');
  });
  afterEach(() => fs.rmSync(root,{recursive:true,force:true}));

  it('uses the installed stdio command for a complete isolated chat commit with a separate manual edit', async () => {
    const manifest = JSON.parse(fs.readFileSync('dist/orca-plugin.json','utf8'));
    const server = manifest.contributes.mcpServers[0];
    const client = new Client({name:'test',version:'1'});
    const transport = new StdioClientTransport({...server,cwd:root,env:{
      PATH:process.env.PATH!, HOME:root, ORCA_GIT_DATA_DIR:store.dataDir,
    }});
    await client.connect(transport);
    try {
      const names = (await client.listTools()).tools.map(t => t.name);
      expect(names).toContain('git_status');
      expect(names.some(name => name.startsWith('app_'))).toBe(false);
      expect((await client.callTool({name:'git_status',arguments:{}})).isError).toBe(true);
      const call = async (name:string, args:Record<string,unknown> = {}) => {
        const result = await client.callTool({name,arguments:{repoPath:repo,...args}});
        expect(result.isError,JSON.stringify(result.content)).not.toBe(true);
        return result.structuredContent as Record<string,unknown>;
      };
      const draft = await call('set_commit_draft',{message:'Local draft'});
      expect(Object.keys(draft)).toEqual(['draft']);
      write('manual\nb\nc\n');
      const {sessionId} = await call('git_edit_begin',{files:['story.txt']});
      write('manual\nb\nagent\n');
      fs.writeFileSync(path.join(repo,'unrelated.txt'),'leave\n');
      await git('add','unrelated.txt');
      const done = await call('git_edit_end',{sessionId,title:'Edit the last line'});
      expect(done.files).toEqual(['story.txt']);
      const preview = await call('git_session_preview',{sessionId});
      expect(preview.diff).toContain('+agent');
      expect(preview.diff).not.toContain('+manual');
      expect(preview.splitFiles).toEqual(['story.txt']);
      await call('git_session_commit',{sessionId,token:preview.token,message:'fix: edit final line'});
      expect(await git('show','HEAD:story.txt')).toBe('a\nb\nagent\n');
      expect(await git('diff','--cached','--name-only')).toBe('unrelated.txt\n');
      expect(await git('diff')).toContain('+manual');
      expect(await git('log','-1','--format=%B')).toContain('Orca-Session: '+sessionId);
    } finally { await client.close(); }
  });

  it.each([true,false])('refuses content drift during AI generation (staged=%s)', async staged => {
    write('first\n');
    if (staged) await git('add','story.txt');
    const files = ['story.txt'];
    const expectedScope = await scopeStamp(repo,files,staged);
    write('later\n');
    if (staged) await git('add','story.txt');
    const result = await handleToolCall(store,'git_commit',{repoPath:repo,expectedScope,message:'stale',
      ...(staged ? {expectedStaged:files} : {files})});
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('停止自动提交');
    expect(await git('log','-1','--format=%s')).toBe('initial\n');
  });
});
