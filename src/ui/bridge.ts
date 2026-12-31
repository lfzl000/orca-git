import type { JsonValue } from 'orca/host';

export interface Response {
  content: Array<{type:'text'; text:string}>;
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
}

export async function request(name:string, args:Record<string,unknown>, workspaceId?:string, signal?: AbortSignal): Promise<Response> {
  if (!window.orca?.plugin) throw new Error('请在 Orca 的插件面板中打开。');
  const payload = JSON.parse(JSON.stringify({ name, args, workspaceId })) as JsonValue;
  const result = await window.orca.plugin.request('git.call', payload, {timeoutMs:120000, signal}) as
    unknown as Response | { chunkId: string; length: number };
  if (!('chunkId' in result)) return result;
  let text = '';
  while (text.length < result.length) {
    const piece = await window.orca.plugin.request('git.chunk', {id:result.chunkId, offset:text.length}, {signal});
    if (!piece || typeof piece !== 'string') throw new Error('读取失败，请刷新');
    text += piece;
  }
  return JSON.parse(text) as Response;
}
