import type { CommitDraft, GenerationMode, GenerationSettings, UiLocale, UserPrefs } from '../shared/types';
import { normalizeGeminiModel } from '../shared/gemini';
import { getMessages } from './i18n';

export const generationLabels: Record<GenerationMode, string> = getMessages('zh').generation.labels;

export function getGenerationLabels(locale: UiLocale = 'zh'): Record<GenerationMode, string> {
  return getMessages(locale).generation.labels;
}

export type GenerationInput = GenerationSettings & { openaiApiKey?: string; geminiApiKey?: string };

export interface GeminiCatalog {
  models: Array<{ id: string; displayName: string }>;
  recommended: string;
}

export function containsCredential(text: string, key?: string) {
  return /AIza[0-9A-Za-z_-]+|AQ\.[0-9A-Za-z_-]+|sk-[0-9A-Za-z_-]{12,}/.test(text) ||
    (!!key && text.includes(key));
}

// Save and connection tests share an allowlist for the active provider. In
// particular, never spread hidden form values into either provider's request.
export function generationForm(prefs: UserPrefs, edits: GenerationInput) {
  const savedMode = prefs.generationMode ?? 'orca';
  const mode = edits.generationMode ?? savedMode;
  const input: GenerationInput = { generationMode: mode };
  let changed = mode !== savedMode;
  let incomplete = false;
  let canTest = false;
  let canListModels = false;
  let invalidModel = false;
  if (mode === 'gemini') {
    // Only the explicit Clear button sets the empty string. Erasing text
    // or pasting spaces retains the existing encrypted key.
    const clearing = !!prefs.hasGeminiKey && edits.geminiApiKey === '';
    const key = clearing ? '' : edits.geminiApiKey?.trim() || undefined;
    if (key !== undefined && !prefs.geminiStorageUnavailable) input.geminiApiKey = key;
    const model = normalizeGeminiModel(edits.geminiModel ?? prefs.geminiModel ?? '');
    invalidModel = model === undefined || containsCredential(model, key);
    if (!invalidModel) input.geminiModel = model;
    changed ||= key !== undefined || model !== (prefs.geminiModel ?? '');
    canListModels = !!(input.geminiApiKey || (prefs.hasGeminiKey && !clearing) || prefs.hasGeminiEnvKey);
    canTest = canListModels && !invalidModel;
    incomplete = invalidModel || (key !== undefined && !!prefs.geminiStorageUnavailable) ||
      (mode !== savedMode && !canListModels && !clearing);
  } else if (mode === 'openai') {
    input.openaiBaseUrl = (edits.openaiBaseUrl ?? prefs.openaiBaseUrl ?? '').trim();
    input.openaiModel = (edits.openaiModel ?? prefs.openaiModel ?? '').trim();
    if (edits.openaiApiKey !== undefined) input.openaiApiKey = edits.openaiApiKey;
    changed ||= input.openaiBaseUrl !== prefs.openaiBaseUrl || input.openaiModel !== prefs.openaiModel ||
      input.openaiApiKey !== undefined;
    incomplete = !input.openaiBaseUrl || !input.openaiModel;
    canTest = !incomplete;
  } else if (mode === 'cli') {
    input.cliModel = (edits.cliModel ?? prefs.cliModel ?? '').trim();
    changed ||= input.cliModel !== (prefs.cliModel ?? '');
  }
  return { input, mode, changed, incomplete, canTest, canListModels, invalidModel };
}

export interface DraftResponse {
  ok?: boolean;
  expectedScope?: string;
  draft?: CommitDraft;
  reason?: string;
}

export interface ChatTarget {
  id: string;
  title: string;
  agent: string;
  busy: boolean;
}

export interface DraftScope {
  repoPath: string;
  files: string[];
  sessionId?: string;
  stagedOnly?: boolean;
  previewToken?: string;
  autoCommit?: boolean;
}

export function scopeKey(paths: string[], staged: boolean) {
  return JSON.stringify([staged, [...paths].sort()]);
}

type CallTool = (name: string, args: Record<string, unknown>, signal: AbortSignal) =>
  Promise<{ structuredContent?: Record<string, unknown> }>;

// Keep the Git attribution ID and the Orca chat receiving the request separate.
// A pinned repository can belong to a different workspace than the current chat.
export async function requestAiDraft(
  scope: DraftScope, settings: GenerationSettings, locale: UiLocale, signal: AbortSignal,
  callTool: CallTool, pickChat: (chats: ChatTarget[]) => Promise<string>,
) {
  const t = getMessages(locale);
  const mode = settings.generationMode ?? 'orca';
  let chatId: string | undefined;
  signal.throwIfAborted();
  if (mode === 'orca') {
    const reply = await callTool('app_list_chats', { repoPath: scope.repoPath }, signal);
    signal.throwIfAborted();
    const chats = reply.structuredContent?.chats as ChatTarget[] | undefined;
    if (!chats?.length) throw new Error(t.generation.missing);
    if (chats.length === 1 && chats[0].busy) throw new Error(t.generation.allBusy);
    chatId = chats.length === 1 ? chats[0].id : await pickChat(chats);
    signal.throwIfAborted();
    if (!chatId || !chats.some(chat => !chat.busy && chat.id === chatId)) throw new Error(t.generation.missing);
  }
  const requestId = Array.from(crypto.getRandomValues(new Uint32Array(4)), n =>
    n.toString(16).padStart(8, '0'),
  ).join('');
  const reply = await callTool('app_generate_ai_draft', {
    ...scope, requestId, generationMode: mode,
    ...(chatId ? { chatId } : {}),
    ...(mode === 'openai' ? { openaiBaseUrl: settings.openaiBaseUrl } : {}),
    ...(mode === 'gemini' ? { geminiModel: settings.geminiModel ?? '' } : {}),
  }, signal);
  signal.throwIfAborted();
  const result = reply.structuredContent as DraftResponse | undefined;
  if (!result?.ok || !result.draft?.message?.trim()) throw new Error(result?.reason || t.app.aiUnavailable);
  const draft = result.draft;
  if (draft.requestId !== requestId || draft.source !== 'ai' || draft.targetSessionId !== scope.sessionId ||
      scopeKey(draft.files ?? [], !!draft.stagedOnly) !== scopeKey(scope.files, !!scope.stagedOnly) ||
      (scope.autoCommit && !result.expectedScope)) throw new Error(t.app.draftScopeMismatch);
  return { draft, expectedScope: result.expectedScope };
}
