import React, { useState } from 'react';
import {
  containsCredential, generationForm, getGenerationLabels, type GenerationInput, type GeminiCatalog,
} from '../generation';
import { normalizeGeminiModel } from '../../shared/gemini';
import { GeminiModelPicker } from './GeminiModelPicker';
import { LOCALE_LABELS, useI18n } from '../i18n';
import {
  COMMIT_RULE_SOURCES,
  GENERATION_MODES,
  UI_LOCALES,
  getCommitRuleSource,
} from '../../shared/types';
import type {
  CommitRuleInfo,
  CommitRuleSource,
  UiLocale,
  UserPrefs,
} from '../../shared/types';

interface SettingsPageProps {
  locale: UiLocale;
  prefs: UserPrefs;
  commitRules: CommitRuleInfo | null;
  historyRules?: CommitRuleInfo | null;
  busy: boolean;
  onChangeLocale: (locale: UiLocale) => Promise<void>;
  onSaveError: (message: string) => void;
  onSaveSettings: (source: CommitRuleSource, rules?: string, generation?: GenerationInput) => Promise<void>;
  onListGeminiModels: (key?: string) => Promise<GeminiCatalog>;
  onTestApi: (input: GenerationInput) => Promise<string | undefined>;
}

export function SettingsPage({
  locale,
  prefs,
  commitRules,
  historyRules = null,
  busy,
  onChangeLocale,
  onSaveSettings,
  onListGeminiModels,
  onTestApi,
  onSaveError,
}: SettingsPageProps) {
  const { t } = useI18n();
  const generationLabels = getGenerationLabels(locale);
  const sourceLabels = t.settings.sourceLabels;
  const [draft, setDraft] = useState<string | null>(null);
  const [draftSource, setDraftSource] = useState<CommitRuleSource | null>(null);
  const [saving, setSaving] = useState(false);
  const [edits, setEdits] = useState<GenerationInput>({});
  const [testing, setTesting] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [manualModel, setManualModel] = useState(false);
  const [loaded, setCatalog] = useState<(GeminiCatalog & { source: string }) | null>(null);
  const [result, setFeedback] = useState<({ error: string } | { model: string }) & { scope: string } | null>(null);
  const { input, mode, changed: generationChanged, incomplete, canTest, canListModels, invalidModel } =
    generationForm(prefs, edits);
  // A second panel can refresh preferences while a test is in flight.
  // Compare against the visible selection without retaining any key here.
  const sourceKey = !canListModels ? 'none'
    : input.geminiApiKey || (prefs.hasGeminiKey && input.geminiApiKey !== '') ? 'local' : 'environment';
  const scope = sourceKey + ':' + (input.geminiModel ?? '');
  const catalog = loaded?.source === sourceKey ? loaded : null;
  const feedback = result?.scope === scope ? result : null;
  const geminiModel = edits.geminiModel ?? prefs.geminiModel ?? '';
  const manualEmpty = mode === 'gemini' && manualModel && !geminiModel.trim();
  const locked = saving || testing || refreshing;
  const updateGeminiKey = (geminiApiKey: string | undefined) => {
    setCatalog(null);
    setFeedback(null);
    setEdits({ ...edits, geminiApiKey });
  };
  const chooseModel = (value: string, manual: boolean) => {
    setFeedback(null);
    setManualModel(manual);
    if (containsCredential(value, edits.geminiApiKey)) {
      setEdits({ ...edits, geminiModel: '' });
      setFeedback({ scope: sourceKey + ':', error: t.settings.geminiModelInvalid });
      return;
    }
    setEdits({ ...edits, geminiModel: value });
  };
  const clearingGemini = edits.geminiApiKey === '';
  const geminiPlaceholder = prefs.hasGeminiKey
    ? (clearingGemini ? t.settings.apiKeyDeletePlaceholder : t.settings.geminiKeepPlaceholder)
    : prefs.hasGeminiEnvKey ? t.settings.geminiEnvPlaceholder : t.settings.geminiPlaceholder;
  const cliModel = edits.cliModel ?? prefs.cliModel ?? '';
  const openaiBaseUrl = edits.openaiBaseUrl ?? prefs.openaiBaseUrl ?? '';
  const openaiModel = edits.openaiModel ?? prefs.openaiModel ?? '';
  const sameUrl = openaiBaseUrl.trim() === prefs.openaiBaseUrl;
  const hasKey = sameUrl && prefs.hasOpenaiKey;
  const savedSource = getCommitRuleSource(prefs);
  const source = draftSource ?? savedSource;
  const customCommitRules = prefs.customCommitRules ?? '';
  const value = draft ?? customCommitRules;
  const rulesChanged = value.trim() !== customCommitRules;
  const changed = source !== savedSource || rulesChanged || generationChanged;
  const needsGlobalRules = source === 'global' && !value.trim();
  const projectPreview = !commitRules
    ? t.settings.projectNoRepo
    : commitRules.previewExcerpt ||
      (commitRules.sourceFiles.length > 0
        ? t.settings.projectNoPreview
        : t.settings.projectFallback);
  const historyPreview = !historyRules
    ? t.settings.historyNoRepo
    : historyRules.previewExcerpt
      ? `${t.settings.historyPreviewIntro}\n\n${historyRules.previewExcerpt}`
      : t.settings.historyFallback;

  const reset = (saved = false) => {
    setDraft(null);
    setDraftSource(null);
    setEdits({});
    setManualModel(false);
    if (!saved || mode !== 'gemini') {
      setCatalog(null);
      setFeedback(null);
    }
  };

  const reportError = (err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    if (mode !== 'gemini') return onSaveError(message);
    setFeedback({ scope, error: containsCredential(message, input.geminiApiKey) ? t.settings.geminiTestError : message });
  };

  const refreshModels = async () => {
    if (!canListModels || busy || locked) return;
    setRefreshing(true);
    setFeedback(null);
    setCatalog(null);
    try {
      const data = await onListGeminiModels(input.geminiApiKey);
      const models = data?.models?.filter(item => item.id && normalizeGeminiModel(item.id) === item.id &&
        !containsCredential(item.id + ' ' + item.displayName, input.geminiApiKey));
      if (!models?.length) throw new Error(t.settings.geminiNoModels);
      const recommended = models.find(model => model.id === data.recommended)?.id ?? '';
      setCatalog({ source: sourceKey, models, recommended });
    } catch (err) {
      reportError(err);
    } finally {
      setRefreshing(false);
    }
  };

  const testApi = async () => {
    if (!canTest || manualEmpty || busy || locked) return;
    setTesting(true);
    setFeedback(null);
    try {
      const model = normalizeGeminiModel(await onTestApi(input));
      if (mode === 'gemini') {
        if (!model || containsCredential(model, input.geminiApiKey)) throw new Error(t.settings.geminiTestError);
        setFeedback({ scope, model });
      }
    } catch (err) {
      reportError(err);
    } finally {
      setTesting(false);
    }
  };

  const save = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!changed || needsGlobalRules || incomplete || manualEmpty || locked || busy) return;
    setSaving(true);
    try {
      await onSaveSettings(source, rulesChanged ? value.trim() : undefined, generationChanged ? input : undefined);
      reset(true);
    } catch (err) {
      reportError(err);
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="settings-page" aria-label={t.settings.pageLabel}>
      <form className="settings-section" onSubmit={(event) => void save(event)}>
        <fieldset className="settings-language" disabled={locked}>
          <legend className="settings-label">{t.settings.languageLegend}</legend>
          <div className="settings-language__options">
            {UI_LOCALES.map((option) => (
              <label className="settings-rule-source" key={option}>
                <input
                  type="radio"
                  name={'ui-locale'}
                  value={option}
                  checked={locale === option}
                  onChange={() => void onChangeLocale(option)}
                />
                {LOCALE_LABELS[option]}
              </label>
            ))}
          </div>
          <p className="overlay__note">{t.settings.languageNote}</p>
        </fieldset>

        <fieldset className="generation-settings" disabled={locked}>
          <legend className="settings-label">{t.settings.generationLegend}</legend>
          <div className="generation-options">
            {GENERATION_MODES.map((id) => (
              <label key={id} className="settings-rule-source">
                <input type="radio" name="generation-mode" checked={mode === id}
                  onChange={() => {
                    setCatalog(null);
                    setFeedback(null);
                    setEdits({ ...edits, generationMode: id });
                  }} />
                {generationLabels[id]}
              </label>
            ))}
          </div>
          {mode === 'orca' && <p className="overlay__note">{t.settings.orcaNote}</p>}
          {mode === 'gemini' && (
            <>
              <label className="settings-label" htmlFor="gemini-key">{t.settings.geminiKeyLabel}</label>
              <div className="settings-key">
                <input id="gemini-key" type="password" className="text-input" autoComplete="off" spellCheck={false}
                  aria-describedby="gemini-key-note" disabled={prefs.geminiStorageUnavailable}
                  placeholder={geminiPlaceholder} value={edits.geminiApiKey ?? ''}
                  onChange={(event) => updateGeminiKey(event.target.value.trim() || undefined)} />
                {prefs.hasGeminiKey && (
                  <button type="button" className="btn btn-xs" disabled={prefs.geminiStorageUnavailable}
                    onClick={() => updateGeminiKey(clearingGemini ? undefined : '')}>
                    {clearingGemini ? t.settings.apiKeyKeepBtn : t.settings.apiKeyClearBtn}
                  </button>
                )}
              </div>
              <p id="gemini-key-note" className="overlay__note">
                {prefs.geminiStorageUnavailable ? t.settings.geminiUnavailable : t.settings.geminiNote}
              </p>
              {!edits.geminiApiKey && (!prefs.hasGeminiKey || clearingGemini) &&
                (prefs.hasGeminiEnvKey || !prefs.geminiStorageUnavailable) && (
                  <p className="overlay__note" role="status">
                    {prefs.hasGeminiEnvKey ? t.settings.geminiEnvNote
                      : clearingGemini ? t.settings.geminiClearing : t.settings.geminiMissing}
                  </p>
                )}
              <GeminiModelPicker catalog={catalog} value={geminiModel} manual={manualModel} invalid={invalidModel}
                refreshing={refreshing} canRefresh={canListModels && !busy}
                onRefresh={() => void refreshModels()} onChoose={chooseModel} />
            </>
          )}
          {mode === 'cli' && (
            <>
              <label className="settings-label" htmlFor="cli-model">{t.settings.cliModelLabel}</label>
              <input id="cli-model" className="text-input" value={cliModel} placeholder={t.settings.cliModelPlaceholder}
                onChange={(e) => setEdits({ ...edits, cliModel: e.target.value })} />
              <p className="overlay__note">{t.settings.cliNote}</p>
            </>
          )}
          {mode === 'openai' && (
            <>
              <p className="overlay__note">{t.settings.openaiNote}</p>
              <label className="settings-label" htmlFor="api-url">{t.settings.apiUrlLabel}</label>
              <input id="api-url" type="url" className="text-input" required placeholder="https://api.openai.com/v1"
                value={openaiBaseUrl} spellCheck={false}
                onChange={(e) => setEdits({ ...edits, openaiBaseUrl: e.target.value, openaiApiKey: undefined })} />
              <label className="settings-label" htmlFor="api-model">{t.settings.apiModelLabel}</label>
              <input id="api-model" className="text-input" required value={openaiModel} placeholder={t.settings.apiModelPlaceholder}
                onChange={(e) => setEdits({ ...edits, openaiModel: e.target.value })} />
              <label className="settings-label" htmlFor="api-key">{t.settings.apiKeyLabel}</label>
              <div className="settings-key">
                <input id="api-key" type="password" className="text-input" autoComplete="off"
                  placeholder={hasKey ? (edits.openaiApiKey === '' ? t.settings.apiKeyDeletePlaceholder : t.settings.apiKeyKeepPlaceholder) : t.settings.apiKeyEmptyPlaceholder}
                  value={edits.openaiApiKey ?? ''}
                  onChange={(e) => setEdits({ ...edits, openaiApiKey: e.target.value || undefined })} />
                {hasKey && (
                  <button type="button" className="btn btn-xs" onClick={() =>
                    setEdits({ ...edits, openaiApiKey: edits.openaiApiKey === '' ? undefined : '' })}>
                    {edits.openaiApiKey === '' ? t.settings.apiKeyKeepBtn : t.settings.apiKeyClearBtn}
                  </button>
                )}
              </div>
              <p className="overlay__note">{t.settings.apiKeyNote}</p>
            </>
          )}
          {(mode === 'gemini' || mode === 'openai') && (
            <button type="button" className="btn btn-sm" disabled={busy || !canTest || manualEmpty}
              title={t.settings.testApiTitle} onClick={() => void testApi()}>
              {testing ? t.settings.testingApi : t.settings.testApi}
            </button>
          )}
          {mode === 'gemini' && feedback && ('error' in feedback
            ? <p role="alert" className="gemini-result">{feedback.error}</p>
            : <p role="status" className="gemini-result">{t.settings.geminiTestOk(feedback.model)}</p>)}
        </fieldset>
        <fieldset className="settings-rule-sources" disabled={saving}>
          <legend className="settings-label">{t.settings.ruleSourcesLegend}</legend>
          {COMMIT_RULE_SOURCES.map((option) => (
            <label className="settings-rule-source" key={option}>
              <input
                type="radio"
                name={'commit-rule-source'}
                value={option}
                checked={source === option}
                onChange={() => {
                  setDraftSource(option);
                }}
              />
              {sourceLabels[option]}
            </label>
          ))}
        </fieldset>
        {source === 'global' ? (
          <>
            <label className="settings-label" htmlFor="custom-commit-rules">
              {t.settings.customRulesLabel}
            </label>
            <textarea
              id="custom-commit-rules"
              className="commit-textarea"
              rows={7}
              value={value}
              disabled={saving}
              aria-describedby="custom-commit-rules-description"
              placeholder={t.settings.customRulesPlaceholder}
              onChange={(event) => setDraft(event.target.value)}
            />
            <p id="custom-commit-rules-description" className="overlay__note">
              {needsGlobalRules ? t.settings.needsGlobalRules : t.settings.globalRulesNote}
            </p>
          </>
        ) : (
          <div className="rule-preview" role="region" aria-label={t.settings.previewLabel(sourceLabels[source])} tabIndex={0}>
            {source === 'default'
              ? t.settings.defaultRulesText
              : source === 'history'
                ? historyPreview
                : projectPreview}
          </div>
        )}
        <div className="settings-actions">
          {changed && (
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              disabled={locked}
              onClick={() => reset()}
            >
              {t.settings.discardUnsaved}
            </button>
          )}
          <button
            type="submit"
            className="btn btn-sm btn-primary"
            disabled={!changed || needsGlobalRules || incomplete || manualEmpty || locked || busy}
          >
            {saving ? t.settings.saving : t.settings.save}
          </button>
        </div>
      </form>

    </section>
  );
}
