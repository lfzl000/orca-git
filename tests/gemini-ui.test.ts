import { describe, expect, it } from 'vitest';
import type { UserPrefs } from '../src/shared/types.js';
import { generationForm, requestAiDraft } from '../src/ui/generation.js';

const defaults: UserPrefs = { includeSessionTrailer: true };
const saved: UserPrefs = { ...defaults, generationMode: 'gemini', hasGeminiKey: true };

describe('Gemini settings form', () => {
  it('keeps Orca as the default and requires a key to start using Gemini', () => {
    expect(generationForm(defaults, {}).mode).toBe('orca');
    expect(generationForm(defaults, { generationMode: 'gemini' })).toMatchObject({
      canTest: false, incomplete: true,
    });
    const envOnly = generationForm({ ...defaults, hasGeminiEnvKey: true }, { generationMode: 'gemini' });
    expect(envOnly.input).toEqual({ generationMode: 'gemini', geminiModel: '' });
    expect(envOnly.canTest).toBe(true);
    expect(envOnly.incomplete).toBe(false);
  });

  it('retains a saved key on blank input and trims replacements', () => {
    for (const geminiApiKey of [undefined, '   ', '\t']) {
      const form = generationForm(saved, { geminiApiKey });
      expect(form.input).toEqual({ generationMode: 'gemini', geminiModel: '' });
      expect(form.changed).toBe(false);
      expect(form.canTest).toBe(true);
    }
    const replaced = generationForm(saved, { geminiApiKey: '  new-key  ' });
    expect(replaced.input).toEqual({ generationMode: 'gemini', geminiModel: '', geminiApiKey: 'new-key' });
    expect(replaced.changed).toBe(true);
    expect(replaced.canTest).toBe(true);
  });

  it('tests only the environment key while an explicit removal is pending', () => {
    for (const hasGeminiEnvKey of [true, false]) {
      const cleared = generationForm({ ...saved, hasGeminiEnvKey }, { geminiApiKey: '' });
      expect(cleared.input).toEqual({ generationMode: 'gemini', geminiModel: '', geminiApiKey: '' });
      expect(cleared.changed).toBe(true);
      expect(cleared.incomplete).toBe(false);
      expect(cleared.canTest).toBe(hasGeminiEnvKey);
    }
  });

  it('never sends hidden provider credentials or model settings', () => {
    const edits = {
      geminiApiKey: 'gemini-example', geminiModel: 'gemini-custom', openaiApiKey: 'api-example', openaiBaseUrl: 'https://example.com/v1',
      openaiModel: 'custom', cliModel: 'cli-model',
    };
    const form = (generationMode: UserPrefs['generationMode']) =>
      generationForm(defaults, { ...edits, generationMode }).input;
    expect(form('gemini')).toEqual({ generationMode: 'gemini', geminiModel: 'gemini-custom', geminiApiKey: 'gemini-example' });
    expect(form('openai')).toEqual({
      generationMode: 'openai', openaiApiKey: 'api-example', openaiBaseUrl: 'https://example.com/v1',
      openaiModel: 'custom',
    });
    expect(form('orca')).toEqual({ generationMode: 'orca' });
    expect(form('cli')).toEqual({ generationMode: 'cli', cliModel: 'cli-model' });
  });

  it('uses the same normalized model for save and test, including switching back to automatic', () => {
    const pinned = { ...saved, geminiModel: 'gemini-old' };
    const initial = generationForm(pinned, {});
    expect(initial.input.geminiModel).toBe('gemini-old');
    expect(initial.changed).toBe(false);
    const changed = generationForm(pinned, { geminiModel: ' models/gemini-new ', geminiApiKey: 'unsaved' });
    expect(changed.input).toEqual({ generationMode: 'gemini', geminiModel: 'gemini-new', geminiApiKey: 'unsaved' });
    expect(changed.changed).toBe(true);
    expect(changed.canTest).toBe(true);
    const automatic = generationForm(pinned, { geminiModel: '' });
    expect(automatic.changed).toBe(true);
    expect(automatic.input).toEqual({ generationMode: 'gemini', geminiModel: '' });
  });

  it('blocks invalid model IDs without preventing a manual list refresh', () => {
    for (const geminiModel of ['models/', 'https://example.com', 'x?key=abc', 'AIzaExample', 'gemini-key-value']) {
      const form = generationForm(saved, { geminiModel, geminiApiKey: 'gemini-key-value' });
      expect(form.incomplete).toBe(true);
      expect(form.canTest).toBe(false);
      expect(form.canListModels).toBe(true);
      expect(form.input).not.toHaveProperty('geminiModel');
    }
  });

  it('includes the saved Gemini model and no credentials in generation requests', async () => {
    for (const geminiModel of [undefined, 'gemini-new']) {
      const calls: string[] = [];
      const prefs = { ...saved, geminiModel, geminiApiKey: 'never-send-this-key' };
      await requestAiDraft({ repoPath: '/project', files: ['sample.ts'] }, prefs, 'en',
        new AbortController().signal, async (name, args) => {
          calls.push(name);
          expect(args.geminiModel).toBe(geminiModel ?? '');
          expect(args).not.toHaveProperty('geminiApiKey');
          return { structuredContent: { ok: true,
            draft: { requestId: args.requestId, files: args.files, source: 'ai', message: 'fix: draft' } } };
        }, async () => { throw new Error('unexpected chat prompt'); });
      expect(calls).toEqual(['app_generate_ai_draft']);
    }
  });

  it('rejects key edits if encrypted storage becomes unavailable', () => {
    const locked = { ...defaults, geminiStorageUnavailable: true };
    const form = generationForm(locked, { generationMode: 'gemini', geminiApiKey: 'pending' });
    expect(form.incomplete).toBe(true);
    expect(form.input).not.toHaveProperty('geminiApiKey');
    expect(form.canTest).toBe(false);
    const env = generationForm({ ...locked, hasGeminiEnvKey: true }, { generationMode: 'gemini' });
    expect(env.canTest).toBe(true);
    expect(env.incomplete).toBe(false);
    expect(env.input).toEqual({ generationMode: 'gemini', geminiModel: '' });
  });
});
