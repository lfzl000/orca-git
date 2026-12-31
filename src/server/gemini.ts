import { normalizeGeminiModel } from '../shared/gemini.js';

const endpoint = 'https://generativelanguage.googleapis.com/v1beta/models';
const noModels = '未找到支持 generateContent 的 Gemini 文本模型，请检查密钥权限或手动填写模型 ID。';

class GeminiError extends Error {
  constructor(message: string, readonly status?: number) { super(message); }
}

function credential(input?: string): string {
  const key = (input ?? process.env.GEMINI_API_KEY)?.trim();
  if (!key) throw new GeminiError('请在设置中填写 Gemini API Key，或配置 GEMINI_API_KEY。');
  return key;
}

export function checkedGeminiModel(value: unknown, key?: string): string {
  const id = normalizeGeminiModel(value);
  if (id === undefined || (key && id.includes(key))) {
    throw new GeminiError('请输入有效的 Gemini 模型 ID，请勿填写密钥或网址。');
  }
  return id;
}

function timeout(ms: number, signal?: AbortSignal) {
  const deadline = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}

// Never relay a raw response body, failed URL, headers or transport exception.
type GeminiRequest = { model: string; prompt: string } | { params: URLSearchParams };

async function request<T>(key: string, signal: AbortSignal, input: GeminiRequest): Promise<T> {
  const model = 'model' in input ? input.model : undefined;
  const suffix = 'params' in input ? '?' + input.params.toString() : '/' + input.model + ':generateContent';
  try {
    const res = await fetch(endpoint + suffix, {
      method: model ? 'POST' : 'GET',
      redirect: 'error',
      headers: { 'x-goog-api-key': key, ...(model ? { 'Content-Type': 'application/json' } : {}) },
      // Newer Gemini models reject legacy sampling parameters such as temperature.
      body: 'prompt' in input ? JSON.stringify({ contents: [{ role: 'user', parts: [{ text: input.prompt }] }] }) : undefined,
      signal,
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      const hint = res.status === 404 && model ? '该模型不存在或当前项目无权使用。请刷新模型并重新选择。'
        : res.status === 404 ? '无法读取模型列表，请检查网络或手动填写模型 ID。'
        : [401, 403].includes(res.status) ? '请检查密钥及项目的 Gemini API 访问权限。'
        : res.status === 400 ? '请检查密钥是否有效、模型是否支持文本生成。'
        : res.status === 429 ? '请检查该项目的模型配额或稍后重试。'
        : '请稍后重试。';
      throw new GeminiError(`Gemini ${model ? '模型 ' + model : '模型列表'} 请求失败（HTTP ${res.status}）。${hint}`, res.status);
    }
    return await res.json() as T;
  } catch (err) {
    if (err instanceof GeminiError) throw err;
    if ((err as Error)?.name === 'TimeoutError' || signal.reason?.name === 'TimeoutError') {
      throw new GeminiError('Gemini API 请求超时。');
    }
    if (signal.aborted) throw new GeminiError('操作已取消。');
    throw new GeminiError('Gemini API 连接失败，请检查网络或模型配置。');
  }
}

interface ModelPage {
  models?: Array<{name?: string; displayName?: string; supportedGenerationMethods?: string[]}>;
  nextPageToken?: string;
}

const nonText = /(?:^|-)(?:audio|image|tts|live|video|transcribe|embedding|robotics|computer-use|deep-research|music|vision|omni|nano-banana)(?:-|$)/;
const stableFlash = /^gemini-(?:\d+(?:\.\d+)?-)?flash(?:-lite)?(?:-latest|-\d{3})?$/;

// Prefer stable low-cost models. Older 2.5 models require prior use for new keys.
// Leave previews, experimental and premium models available for explicit selection.
function priority(id: string) {
  if (!stableFlash.test(id)) return 10;
  const legacy = /^gemini-[12][.-]/.test(id);
  return (legacy ? 4 : 0) + (id.includes('-lite') ? 0 : 2) + (id.endsWith('-latest') ? 1 : 0);
}

async function catalog(key: string, signal: AbortSignal) {
  const found = new Map<string, string>();
  const seen = new Set<string>();
  let token = '';
  do {
    const params = new URLSearchParams({ pageSize: '1000' });
    if (token) params.set('pageToken', token);
    const page = await request<ModelPage>(key, signal, {params});
    if (!Array.isArray(page?.models)) throw new GeminiError(noModels);
    for (const item of page.models) {
      const id = normalizeGeminiModel(item?.name);
      if (!id || id.includes(key) || nonText.test(id) || !Array.isArray(item.supportedGenerationMethods) ||
          !item.supportedGenerationMethods.includes('generateContent')) continue;
      const label = typeof item.displayName === 'string' ? item.displayName.trim() : '';
      const safe = /^[\p{L}\p{N} ._()\-]{1,100}$/u.test(label) && !label.includes(key);
      if (!found.has(id)) found.set(id, safe ? label : id);
    }
    token = page.nextPageToken ?? '';
    if (typeof token !== 'string' || token.length > 4096 || token.includes(key) || seen.has(token) || seen.size >= 20) {
      throw new GeminiError('Gemini 模型列表分页异常，请稍后重试。');
    }
    seen.add(token);
  } while (token);
  const models = Array.from(found, ([id, displayName]) => ({id, displayName}))
    .sort((a, b) => priority(a.id) - priority(b.id) || b.id.localeCompare(a.id, 'en', {numeric:true}));
  if (!models.length) throw new GeminiError(noModels);
  const automatic = models.map(m => m.id).filter(id => stableFlash.test(id)).slice(0, 2);
  return { models, automatic };
}

export async function listGeminiModels(input?: string, signal?: AbortSignal) {
  const {models, automatic} = await catalog(credential(input), timeout(15_000, signal));
  return {models, recommended:automatic[0] ?? ''};
}

interface GenerationResponse {
  candidates?: Array<{finishReason?: string; content?: {parts?: Array<{text?: string; thought?: boolean}>}}>;
}

export interface GeminiOptions {
  geminiApiKey?: string;
  geminiModel?: string;
  maxWaitMs?: number;
  signal?: AbortSignal;
}

export async function generateGeminiText(prompt: string, options: GeminiOptions) {
  const key = credential(options.geminiApiKey);
  const signal = timeout(options.maxWaitMs ?? 25_000, options.signal);
  const fixed = checkedGeminiModel(options.geminiModel ?? process.env.ORCA_GIT_MODEL ?? '', key);
  const choices = fixed ? [fixed] : (await catalog(key, signal)).automatic;
  let model = choices[0];
  if (!model) throw new GeminiError('没有可自动选择的稳定版 Flash 模型，请刷新模型并手动选择。');
  const generate = (id: string) => request<GenerationResponse>(key, signal, {model:id, prompt});
  let json: GenerationResponse;
  try {
    json = await generate(model);
  } catch (err) {
    // ListModels can include inaccessible models. Only automatic selection may
    // try a second Flash model, and only when the first endpoint was missing.
    if (!(err instanceof GeminiError) || err.status !== 404 || !choices[1]) throw err;
    model = choices[1];
    json = await generate(model);
  }
  const candidate = json?.candidates?.[0];
  const parts = candidate?.content?.parts;
  const text = Array.isArray(parts)
    ? parts.filter(p => !p?.thought && typeof p?.text === 'string').map(p => p.text).join('').trim()
    : '';
  if (!text || (candidate?.finishReason && candidate.finishReason !== 'STOP') || text.includes(key)) {
    throw new GeminiError('Gemini API 未返回可用的完整文本。');
  }
  return { text, model };
}
