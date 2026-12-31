import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { OrcaWorkerApi, PanelRequestContext } from 'orca/worker';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import activate from '../src/orca/worker.js';
import { GeminiKeys } from '../src/orca/gemini-key.js';
import { PluginStore } from '../src/shared/store.js';
import { runGit } from '../src/shared/git.js';
import { type McpToolCallResponse, handleToolCall } from '../src/server/tools.js';

const savedKey = 'test-saved-key';
const envKey = 'test-env-key';
const unsaved = 'test-replacement';
function fixture() {
  const state = { protected:true, stored:null as string | null, repo:'', failWrite:false };
  const call = vi.fn(async (name:string, params?: {key?:string; value?:string}) => {
    if (name === 'secrets.protection') return {status: state.protected ? 'os-keyring' : 'unavailable'};
    if (name.startsWith('secrets.')) {
      expect(params?.key).toBe('gemini-api-key');
      if (name === 'secrets.get') return {value:state.stored};
      if (state.failWrite) throw new Error('Never reflect ' + params?.value);
      state.stored = name === 'secrets.set' ? params?.value ?? null : null;
      return {ok:true};
    }
    if (name === 'workspace.readContext') return state.repo ? {workspaceId:'one'} : null;
    if (name === 'workspace.list') return {workspaces:state.repo ? [{id:'one',kind:'worktree',hostId:'local',path:state.repo}] : []};
    if (name === 'agents.list') return {agents:[]};
    if (name === 'statusBar.update') return {};
    throw new Error('unexpected host call ' + name);
  });
  const host = {call} as unknown as OrcaWorkerApi['host'];
  const boot = () => {
    const handles = new Map<string,(input:unknown,context:PanelRequestContext)=>Promise<McpToolCallResponse>>();
    activate({host, commands:{register:vi.fn()},events:{on:vi.fn()},hooks:{on:vi.fn()},log:vi.fn(),
      panels:{handle:handles.set.bind(handles),post:vi.fn()}} as unknown as OrcaWorkerApi);
    return async (name:string, args:Record<string,unknown>={}) => {
      const res = await handles.get('git.call')!({name,args}, {
        panel:{id:'panel',contributionId:'git',surface:'panel'}, signal:new AbortController().signal,
      });
      expect(JSON.stringify(res)).not.toMatch(/test-saved-key|test-env-key|test-replacement/);
      return res;
    };
  };
  return {state,boot,host,call};
}

describe('Gemini in Orca settings', () => {
  let dir:string;
  let store:PluginStore;
  let orca:ReturnType<typeof fixture>;
  const response = (text='OK') => Response.json({
    candidates:[{finishReason:'STOP',content:{parts:[{text}]}}],
  });
  const network = vi.fn<typeof fetch>();
  const save = (key?:string) => ({generationMode:'gemini',geminiApiKey:key});
  beforeEach(() => {
    dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'orca-gemini-')));
    vi.stubEnv('ORCA_GIT_DATA_DIR',path.join(dir,'data'));
    vi.stubEnv('GEMINI_API_KEY',envKey);
    vi.stubEnv('ORCA_GIT_MODEL','gemini-test-model');
    store=new PluginStore();
    orca=fixture();
    network.mockReset().mockImplementation(async()=>response());
    vi.stubGlobal('fetch',network);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    fs.rmSync(dir,{recursive:true,force:true});
  });

  const model = (id:string, displayName?:string) => ({
    name:'models/'+id, displayName, supportedGenerationMethods:['generateContent'],
  });
  const models = (...ids:string[]) => Response.json({models:ids.map(id=>model(id))});

  it('paginates Gemini models with the draft key and lists text candidates only, without touching a repo', async () => {
    orca.state.stored=savedKey;
    const plugin=orca.boot();
    network.mockResolvedValueOnce(Response.json({models:[
      model('gemini-2.5-flash-lite'), model('gemini-3.8-flash'), model('gemini-3.5-flash-lite','Gemini 3.5 Flash Lite'),
      model('gemini-4-neon',unsaved), model('gemini-3.1-flash-lite-preview'),
      model('gemini-nano-banana-3'),model('gemini-omni-1.2-flash'),model('gemini-2.5-flash-native-audio-preview'),
      model('gemini-3.5-flash-image'),model('gemini-3-flash-tts'),model('gemini-embedding-2'),
      model('gemini-4-live'), model('gemini-3.5-transcribe'), model('gemini-unsafe?key='+unsaved),
      model('gemini-'+unsaved), model('other-3-flash'),{...model('gemini-9-flash'),supportedGenerationMethods:['countTokens']},
    ],nextPageToken:'p 2&3'}))
      .mockResolvedValueOnce(models('gemini-3.1-flash-lite','gemini-3.5-flash-lite','gemini-flash-lite-latest'));
    const res=await plugin('app_list_gemini_models',{geminiApiKey:unsaved});
    expect(res.structuredContent?.recommended).toBe('gemini-3.5-flash-lite');
    const rows=res.structuredContent?.models as {id:string;displayName:string}[];
    expect(rows.map(m=>m.id)).toEqual(['gemini-3.5-flash-lite','gemini-3.1-flash-lite','gemini-flash-lite-latest',
      'gemini-3.8-flash','gemini-2.5-flash-lite','gemini-4-neon','gemini-3.1-flash-lite-preview']);
    expect(rows[0].displayName).toBe('Gemini 3.5 Flash Lite');
    expect(rows[5].displayName).toBe(rows[5].id);
    expect(network).toHaveBeenCalledTimes(2);
    for (const [url,opts] of network.mock.calls) {
      expect(String(url)).toMatch(/^https:\/\/generativelanguage\.googleapis\.com\/v1beta\/models\?pageSize=1000/);
      expect(String(url)).not.toContain(unsaved);
      expect(opts).toMatchObject({method:'GET',redirect:'error',headers:{'x-goog-api-key':unsaved}});
      expect(opts?.body).toBeUndefined();
    }
    expect(new URL(String(network.mock.calls[1][0])).searchParams.get('pageToken')).toBe('p 2&3');
    expect(orca.state.stored).toBe(savedKey);
    expect(orca.call).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(store.dataDir,'state.json'))).toBe(false);
  });

  it('uses an explicit model for testing, saves a bare ID and permits overriding the old environment setting with automatic', async () => {
    const plugin=orca.boot();
    expect(store.getPrefs().geminiModel).toBe('gemini-test-model');
    const selected={...save(savedKey),geminiModel:' models/gemini-3.5-flash-lite '};
    expect((await plugin('app_test_gemini',selected)).structuredContent?.model).toBe('gemini-3.5-flash-lite');
    expect(network.mock.calls[0][0]).toContain('/models/gemini-3.5-flash-lite:generateContent');
    expect(network.mock.calls[0][1]?.body).not.toContain('temperature');
    expect(orca.state.stored).toBeNull();
    expect((await plugin('app_update_prefs',selected)).structuredContent?.prefs).toMatchObject({geminiModel:'gemini-3.5-flash-lite'});
    const restarted=orca.boot();
    expect((await restarted('app_test_gemini')).structuredContent?.model).toBe('gemini-3.5-flash-lite');
    expect((await restarted('app_test_gemini',{geminiModel:'gemini-4-neon'})).structuredContent?.model).toBe('gemini-4-neon');
    expect(store.getPrefs().geminiModel).toBe('gemini-3.5-flash-lite');
    await restarted('app_update_prefs',{...save(),geminiModel:''});
    expect(store.getPrefs().geminiModel).toBe('');
    network.mockResolvedValueOnce(models('gemini-2.5-flash-lite','gemini-3.8-flash'));
    expect((await restarted('app_test_gemini')).structuredContent?.model).toBe('gemini-3.8-flash');
    expect(network.mock.calls.at(-1)?.[1]?.headers).toMatchObject({'x-goog-api-key':savedKey});
  });

  it('retries a 404 once on automatic and never silently switches a fixed model or retries quota errors', async () => {
    const plugin=orca.boot();
    const auto={geminiModel:''};
    const page=()=>models('gemini-3.5-flash-lite','gemini-3.8-flash','gemini-2.5-flash-lite');
    network.mockResolvedValueOnce(page()).mockResolvedValueOnce(new Response(envKey,{status:404}));
    expect((await plugin('app_test_gemini',auto)).structuredContent).toEqual({model:'gemini-3.8-flash'});
    expect(network).toHaveBeenCalledTimes(3);
    expect(network.mock.calls[1][0]).toContain('gemini-3.5-flash-lite:generateContent');
    expect(network.mock.calls[2][0]).toContain('gemini-3.8-flash:generateContent');
    network.mockResolvedValueOnce(new Response(envKey,{status:404}));
    const failure=await plugin('app_test_gemini',{geminiModel:'gemini-2.5-flash-lite'});
    expect(failure.isError).toBe(true);
    expect(failure.content[0].text).toMatch(/gemini-2.5-flash-lite.*404.*刷新模型/);
    expect(network).toHaveBeenCalledTimes(4);
    network.mockResolvedValueOnce(page()).mockResolvedValueOnce(new Response(envKey,{status:429}));
    expect((await plugin('app_test_gemini',auto)).content[0].text).toMatch(/429.*配额/);
    expect(network).toHaveBeenCalledTimes(6);
    network.mockResolvedValueOnce(models('gemini-3.1-pro-preview','gemini-4-carbon'));
    expect((await plugin('app_test_gemini',auto)).isError).toBe(true);
    expect(network).toHaveBeenCalledTimes(7);
  });

  it('rejects unsafe IDs before contacting Google or changing either preference or credential', async () => {
    const plugin=orca.boot();
    for (const id of ['models/','models/../key','gemini-id:generateContent','gemini-a/b','gemini-x?key=abc',
      'AIzaExample','gemini-'+unsaved,'gemini-'+('x'.repeat(140)),{},false,null]) {
      const args={...save(unsaved),geminiModel:id};
      expect((await plugin('app_test_gemini',args)).isError).toBe(true);
      expect((await plugin('app_update_prefs',args)).isError).toBe(true);
    }
    expect((await plugin('app_update_prefs',{generationMode:'orca',geminiModel:'gemini-4-neon'})).isError).toBe(true);
    expect(network).not.toHaveBeenCalled();
    expect(orca.state.stored).toBeNull();
    expect(fs.existsSync(path.join(store.dataDir,'state.json'))).toBe(false);
  });

  it('rejects empty, looping or failed model pages without exposing provider details', async () => {
    const plugin=orca.boot();
    const loop=()=>Response.json({models:[model('gemini-3.5-flash-lite')],nextPageToken:'repeated'});
    network.mockResolvedValueOnce(models('gemini-3.1-flash-image'))
      .mockResolvedValueOnce(loop()).mockResolvedValueOnce(loop())
      .mockResolvedValueOnce(new Response(envKey,{status:403}))
      .mockRejectedValueOnce(new Error(envKey));
    for (let i=0;i<4;i++) expect((await plugin('app_list_gemini_models')).isError).toBe(true);
    vi.stubEnv('GEMINI_API_KEY','');
    expect((await plugin('app_list_gemini_models')).isError).toBe(true);
    expect(network).toHaveBeenCalledTimes(5);
  });

  it('stores, preserves, rotates and deletes only in the Orca secret store across worker restarts', async () => {
    const plugin=orca.boot();
    expect((await plugin('app_update_prefs',save('  '+savedKey+'  '))).structuredContent?.prefs)
      .toMatchObject({hasGeminiKey:true,hasGeminiEnvKey:true,geminiStorageUnavailable:false,generationMode:'gemini'});
    expect(orca.state.stored).toBe(savedKey);
    const restarted=orca.boot();
    expect((await restarted('app_refresh_state')).structuredContent?.prefs).toMatchObject({hasGeminiKey:true});
    await restarted('app_update_prefs',{generationMode:'orca'});
    await restarted('app_update_prefs',save());
    expect(orca.state.stored).toBe(savedKey);
    expect((await restarted('app_update_prefs',save('   '))).isError).toBe(true);
    expect(orca.state.stored).toBe(savedKey);
    await restarted('app_update_prefs',save(unsaved));
    expect(orca.state.stored).toBe(unsaved);
    const onDisk=fs.readFileSync(path.join(store.dataDir,'state.json'),'utf8');
    expect(onDisk).not.toMatch(/test-(saved|env|replacement)|geminiApiKey|hasGemini|geminiStorage/);
    expect((await restarted('app_update_prefs',save(''))).structuredContent?.prefs).toMatchObject({hasGeminiKey:false});
    expect(orca.state.stored).toBeNull();
    expect(network).not.toHaveBeenCalled();
  });

  it('tests with typed, saved, then environment credentials without opening a repository or saving edits', async () => {
    const plugin=orca.boot();
    orca.state.stored=savedKey;
    for (const [input,expected] of [[unsaved,unsaved],[undefined,savedKey],['',envKey]] as const) {
      expect((await plugin('app_test_gemini',{geminiApiKey:input})).isError).toBeFalsy();
      const [url,options]=network.mock.calls.at(-1)!;
      expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-test-model:generateContent');
      expect(options?.redirect).toBe('error');
      expect(options?.headers).toMatchObject({'x-goog-api-key':expected});
      expect(JSON.parse(String(options?.body)).contents).toEqual([{role:'user',parts:[{text:'Reply only OK.'}]}]);
      expect(String(options?.body)).not.toContain(expected);
    }
    expect(orca.call.mock.calls.every(([name])=>name.startsWith('secrets.'))).toBe(true);
    expect(orca.state.stored).toBe(savedKey);
    expect(fs.existsSync(path.join(store.dataDir,'state.json'))).toBe(false);
  });

  it('uses the saved key for generation after restarting, then uses GEMINI_API_KEY when cleared', async () => {
    const repoPath=path.join(dir,'repo');
    fs.mkdirSync(repoPath);
    await runGit(repoPath,['init','-b','main']);
    fs.writeFileSync(path.join(repoPath,'sample.txt'),'selected change\n');
    await runGit(repoPath,['add','sample.txt']);
    const geminiModel = 'gemini-3.5-flash-lite';
    await orca.boot()('app_update_prefs',{...save(savedKey),geminiModel});
    orca.state.repo=repoPath;
    const plugin=orca.boot();
    const args={repoPath,files:['sample.txt'],stagedOnly:true,requestId:'a',generationMode:'gemini',geminiModel};
    const stale=await plugin('app_generate_ai_draft',{...args,geminiModel:''});
    expect(stale.isError).toBe(true);
    expect(network).not.toHaveBeenCalled();
    for (const key of [savedKey,envKey]) {
      network.mockResolvedValueOnce(response('feat: sample'));
      const result=await plugin('app_generate_ai_draft',args);
      expect(result.structuredContent).toMatchObject({ok:true,provider:'gemini-api',model:geminiModel,draft:{message:'feat: sample'}});
      expect(network.mock.calls.at(-1)![0]).toContain('/models/'+geminiModel+':generateContent');
      const opts=network.mock.calls.at(-1)![1]!;
      expect(opts.headers).toMatchObject({'x-goog-api-key':key});
      expect(opts.body).toContain('selected change');
      await plugin('app_update_prefs',save(''));
    }
  });

  it('rejects incomplete settings and failed secret writes without changing preferences or echoing input', async () => {
    const plugin=orca.boot();
    orca.state.stored=savedKey;
    for (const args of [{...save(unsaved),commitRuleSource:'global'}, {...save(unsaved),generationMode:'openai'},
        {...save(unsaved),openaiApiKey:'unrelated'},save('bad\nvalue')]) {
      expect((await plugin('app_update_prefs',args)).isError).toBe(true);
    }
    orca.state.failWrite=true;
    expect((await plugin('app_update_prefs',save(unsaved))).isError).toBe(true);
    orca.state.protected=false;
    expect((await plugin('app_refresh_state')).structuredContent?.prefs).toMatchObject({geminiStorageUnavailable:true});
    expect((await plugin('app_update_prefs',save(unsaved))).isError).toBe(true);
    expect(orca.state.stored).toBe(savedKey);
    expect(store.getPrefs().generationMode).toBeUndefined();
  });

  it('rolls the credential back after an ordinary preference write failure', async () => {
    orca.state.stored=savedKey;
    vi.spyOn(store,'updatePrefs').mockImplementation(()=>{ throw new Error('disk error'); });
    const result=await handleToolCall(store,'app_update_prefs',save(unsaved),{geminiKeys:new GeminiKeys(orca.host)});
    expect(result.isError).toBe(true);
    expect(orca.state.stored).toBe(savedKey);
  });

  it('never exposes raw Gemini API or transport failures, and never contacts Gemini without a key', async () => {
    const plugin=orca.boot();
    vi.stubEnv('GEMINI_API_KEY','');
    expect((await plugin('app_test_gemini')).isError).toBe(true);
    expect(network).not.toHaveBeenCalled();
    network.mockResolvedValueOnce(new Response(savedKey,{status:403}))
      .mockRejectedValueOnce(new Error('transport '+savedKey))
      .mockResolvedValueOnce(response(savedKey))
      .mockResolvedValueOnce(Response.json({candidates:[{finishReason:'MAX_TOKENS',content:{parts:[{text:'partial'}]}}]}));
    for (let n=0;n<4;n++) {
      expect((await plugin('app_test_gemini',save(savedKey))).isError).toBe(true);
    }
  });
});
