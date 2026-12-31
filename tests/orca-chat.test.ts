import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateInChat, listChats, readChatAnswer, readChatSnapshot, type OrcaCommand } from '../src/orca/chat.js';
import { handleToolCall } from '../src/server/tools.js';
import { generateAiCommitDraft } from '../src/server/ai-draft.js';
import { PluginStore } from '../src/shared/store.js';
import { runGit } from '../src/shared/git.js';
import { trackTool } from '../src/orca/tracker.js';

const chatId = randomUUID();
const folder = 'folder:' + randomUUID();
const active = { focused:true, live:true, view:{activeWorkspace:{hostId:'local', workspaceKey:folder}} };
const current = { kind:'chat', orcaSessionId:chatId, worktreeId:folder, hostId:'local', state:'done', agent:'codex', title:'This chat' };
const ticketOf = (args:string[]) => args[3].match(/"requestId":"([^"]+)"/)![1];

function cli(handle: OrcaCommand, chat = current): OrcaCommand {
  return async (args, signal) => {
    if (args[0] === 'window') return { windows:[active] };
    if (args[1] === 'list') {
      expect(args).toEqual(['agent','list','--worktree',folder]);
      return { agents:[chat, {...chat,kind:'terminal'}, {...chat,hostId:'ssh:test'}, {...chat,worktreeId:'other'}] };
    }
    return handle(args, signal);
  };
}

describe('current Orca chat generation', {timeout:15000}, () => {
  let root:string;
  let repo:string;
  let store:PluginStore;
  const git = async (...args:string[]) => (await runGit(repo,args)).stdout;
  const write = (text:string) => fs.writeFileSync(path.join(repo,'a.txt'),text);
  beforeEach(async () => {
    root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'orca-chat-')));
    repo=path.join(root,'project');
    fs.mkdirSync(repo);
    store=new PluginStore(path.join(root,'data'));
    await git('init','-b','main');
    await git('config','user.name','Orca Git');
    await git('config','user.email','test@example.com');
    await git('config','commit.gpgsign','false');
    await git('config','core.hooksPath',path.join(root,'no-hooks'));
    write('one\ntwo\n');
    await git('add','a.txt');
    await git('commit','-m','initial');
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root,{recursive:true,force:true});
  });

  it('migrates the old automatic provider and never tries another model when the chat fails', async () => {
    fs.mkdirSync(store.dataDir);
    fs.writeFileSync(path.join(store.dataDir,'state.json'), JSON.stringify({generationMode:'auto'}));
    expect(store.getPrefs().generationMode).toBe('orca');
    const fetch = vi.spyOn(globalThis,'fetch').mockRejectedValue(new Error('unexpected network'));
    const args = {
      repoRoot:repo, branch:'main', files:['a.txt'], diff:'+data',
      commitRules:{sourceFiles:[], rawExcerpt:'', detectedStyle:'conventional' as const,
        language:'zh' as const, allowSessionTrailer:true, hints:[]},
    };
    await expect(generateAiCommitDraft(args, {
      geminiApiKey:'should-not-be-used', currentChat:async () => {throw new Error('no chat');},
    })).rejects.toThrow('no chat');
    expect((await generateAiCommitDraft(args,{geminiApiKey:'unused'})).ok).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('uses only focused local chat IDs and refuses a changed, busy, missing or ambiguous target', async () => {
    const sends = vi.fn(async () => ({}));
    expect(await listChats(cli(sends))).toEqual([{id:chatId,title:'This chat',agent:'codex',busy:false}]);
    await expect(generateInChat(store,repo,'draft',randomUUID(),undefined,cli(sends))).rejects.toThrow(/切换/);
    await expect(generateInChat(store,repo,'draft',chatId,undefined,cli(sends,{...current,state:'working'}))).rejects.toThrow(/忙碌/);
    await expect(listChats(async () => ({windows:[active,active]}))).rejects.toThrow();
    expect(await listChats(async () => ({windows:[{...active,focused:false}],agents:[current]}))).toHaveLength(1);
    await expect(listChats(async () => ({windows:[active],agents:[current],truncated:true}))).rejects.toThrow();
    expect(sends).not.toHaveBeenCalled();
  });

  it('resolves the actual stdio MCP snapshot and reply, preserving staged scope and keeping the diff out of arguments', async () => {
    const server = JSON.parse(fs.readFileSync('dist/orca-plugin.json','utf8')).contributes.mcpServers[0];
    const client = new Client({name:'test',version:'1'});
    await client.connect(new StdioClientTransport({...server,cwd:root,env:{
      PATH:process.env.PATH!,HOME:root,ORCA_GIT_DATA_DIR:store.dataDir,
    }}));
    try {
      write('staged-only\ntwo\n');
      await git('add','a.txt');
      write('staged-only\nprivate-unstaged\n');
      let ticket = '';
      let innerId = '';
      const dispatch = vi.fn<OrcaCommand>(async args => {
        expect(args.slice(0,3)).toEqual(['agent','send','orca_session_id:'+chatId]);
        expect(args.join(' ')).not.toMatch(/staged-only|private-unstaged|a\.txt|--now/);
        ticket = ticketOf(args);
        const file = path.join(store.dataDir,'draft-requests',ticket+'.json');
        expect(fs.statSync(file).mode & 0o777).toBe(0o600);
        const bad = await client.callTool({name:'git_commit_context',arguments:{requestId:ticket,repoPath:root}});
        expect(bad.isError).toBe(true);
        const res = await client.callTool({name:'git_commit_context',arguments:{requestId:ticket}});
        expect(res.isError).not.toBe(true);
        const frozen = res.structuredContent as Record<string, unknown>;
        innerId = String(frozen.requestId);
        expect(innerId).not.toBe(ticket);
        expect(frozen.repoPath).toBe(repo);
        expect(frozen.prompt).toContain('+staged-only');
        expect(frozen.prompt).not.toContain('private-unstaged');
        const saved = await client.callTool({name:'set_commit_draft',arguments:{
          requestId:innerId, repoPath:frozen.repoPath, message:'fix: update first line',
        }});
        expect(saved.isError).not.toBe(true);
        return {};
      });
      const ctx = { orcaCommand:cli(dispatch) };
      const {structuredContent} = await handleToolCall(store,'app_list_chats',{repoPath:repo},ctx);
      expect(structuredContent?.chats).toMatchObject([{id:chatId}]);
      const result = await handleToolCall(store,'app_generate_ai_draft',{
        repoPath:repo,chatId,files:['a.txt'],stagedOnly:true,autoCommit:true,requestId:'panel-id',
      },ctx);
      expect(result.structuredContent).toMatchObject({ok:true,provider:'orca-chat',expectedScope:expect.any(String),
        draft:{message:'fix: update first line',requestId:'panel-id',files:['a.txt'],stagedOnly:true}});
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(store.getDraft(repo)).toBeNull();
      expect(store.getDraftReply(repo,innerId)).toBeNull();
      const expired = await client.callTool({name:'git_commit_context',arguments:{requestId:ticket}});
      expect(expired.isError).toBe(true);
      expect(await git('log','-1','--format=%s')).toBe('initial\n');
    } finally { await client.close(); }
  });

  it('only gives the selected lines in an isolated preview to the current chat, independent of the file owner', async () => {
    write('manual\ntwo\n');
    const event = {repo,sessionId:'file-owner',toolName:'edit',args:{path:'a.txt'},callId:'edit1'};
    await trackTool(store,{...event,phase:'before'});
    write('manual\nagent-line\n');
    await trackTool(store,{...event,phase:'after'});
    const scope={repoPath:repo,sessionId:'file-owner'};
    const preview=(await handleToolCall(store,'git_session_preview',scope)).structuredContent!;
    const orcaCommand=cli(async args=>{
      const data=readChatSnapshot(store,ticketOf(args));
      expect(data.prompt).toContain('+agent-line');
      expect(data.prompt).not.toContain('manual');
      await handleToolCall(store,'set_commit_draft',{repoPath:repo,requestId:data.requestId,message:'feat: picked lines'});
      return {};
    });
    const draft=await handleToolCall(store,'app_generate_ai_draft',{...scope,
      chatId,requestId:'panel',files:preview.files,previewToken:preview.token,
    },{orcaCommand});
    expect(draft.structuredContent?.draft).toMatchObject({message:'feat: picked lines',targetSessionId:'file-owner'});
  });

  it('discards a reply if the chat disappeared and never resends', async () => {
    let sent=0;
    const orcaCommand:OrcaCommand=async args => {
      if (args[0]==='window') return {windows:[active]};
      if (args[1]==='list') return {agents:[sent ? {...current,orcaSessionId:randomUUID()} : current]};
      sent++;
      const data=readChatSnapshot(store,ticketOf(args));
      await handleToolCall(store,'set_commit_draft',{repoPath:repo,requestId:data.requestId,message:'late'});
      return {};
    };
    await expect(generateInChat(store,repo,'draft',chatId,undefined,orcaCommand)).rejects.toThrow(/切换/);
    expect(sent).toBe(1);
    expect(store.getDraft(repo)).toBeNull();
  });

  it('cancels a pending request, removes its context, and ignores its late reply', async () => {
    const controller=new AbortController();
    let ticket='';
    let requestId='';
    const run=cli(async args=>{
      ticket=ticketOf(args);
      requestId=readChatSnapshot(store,ticket).requestId;
      controller.abort();
      return {};
    });
    await expect(generateInChat(store,repo,'draft',chatId,controller.signal,run)).rejects.toThrow(/取消/);
    expect(() => readChatSnapshot(store,ticket)).toThrow();
    await handleToolCall(store,'set_commit_draft',{repoPath:repo,requestId,message:'late'});
    expect(store.getDraft(repo)).toBeNull();
    expect(() => readChatSnapshot(store,'../../state')).toThrow();
  });

  it.each(['success','failed'])('checks the exact receipt before reading a fallback with outcome %s', async outcome => {
    let requestId='';
    const receipt=randomUUID();
    const bridge=vi.fn<OrcaCommand>(async args=>{
      if (args[1]==='send') {
        requestId=readChatSnapshot(store,ticketOf(args)).requestId;
        return {requestId:receipt};
      }
      if (args[1]==='wait') {
        expect(args[2]).toBe(receipt);
        return {status:'done',outcome};
      }
      expect(args[1]).toBe('read');
      return {kind:'chat',orcaSessionId:chatId,entries:[
        {kind:'message',role:'assistant',text:JSON.stringify({requestId,message:'fix: exact'})},
      ]};
    });
    const result=generateInChat(store,repo,'draft',chatId,undefined,cli(bridge));
    if (outcome==='success') await expect(result).resolves.toBe('fix: exact');
    else await expect(result).rejects.toThrow(/未正常完成/);
    expect(bridge).toHaveBeenCalledTimes(outcome==='success'?3:2);
  });

  it('accepts only an exact structured fallback from the original conversation', async () => {
    const requestId=randomUUID();
    const entry={kind:'message',role:'assistant',text:JSON.stringify({requestId,message:'fix: scoped'})};
    const history={kind:'chat',orcaSessionId:chatId,entries:[entry]};
    expect(readChatAnswer(history,chatId,requestId)).toBe('fix: scoped');
    expect(readChatAnswer(history,chatId,randomUUID())).toBeUndefined();
    expect(readChatAnswer(history,randomUUID(),requestId)).toBeUndefined();
    expect(readChatAnswer({...history,entries:[{...entry,role:'user'}]},chatId,requestId)).toBeUndefined();
  });
});
