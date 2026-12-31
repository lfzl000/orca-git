import React from 'react';
import { useI18n } from '../i18n';
import type { GeminiCatalog } from '../generation';

interface Props {
  catalog: GeminiCatalog | null;
  value: string;
  manual: boolean;
  invalid: boolean;
  refreshing: boolean;
  canRefresh: boolean;
  onRefresh: () => void;
  onChoose: (value: string, manual: boolean) => void;
}

export function GeminiModelPicker({ catalog, value, manual, invalid, refreshing, canRefresh, onRefresh, onChoose }: Props) {
  const { t: { settings: t } } = useI18n();
  const unlisted = !manual && value && !catalog?.models.some(model => model.id === value);
  const option = (id: string, title?: string) => (
    <label key={id} className="settings-rule-source" title={title}>
      <input type="radio" name="gemini-model" checked={!manual && id === value} onChange={() => onChoose(id, false)} />
      <span>{id || t.geminiAuto}</span>
    </label>
  );
  return (
    <div className="gemini-picker" role="group" aria-labelledby="gemini-model-label">
      <div className="gemini-picker__heading">
        <strong id="gemini-model-label" className="settings-label">{t.geminiModel}</strong>
        <button type="button" className="btn btn-xs" disabled={!canRefresh}
          title={t.geminiRefreshTitle} onClick={onRefresh}>
          {refreshing ? t.geminiRefreshing : t.geminiRefresh}
        </button>
      </div>
      <p className="overlay__note">{t.geminiRefreshHint}</p>
      {option('')}
      {unlisted && option(value)}
      {catalog && (
        <>
          {catalog.recommended && <p className="overlay__note">{t.geminiRecommended(catalog.recommended)}</p>}
          <div className="gemini-picker__list">
            {catalog.models.map(model => option(model.id, model.displayName))}
          </div>
          {unlisted && <p className="overlay__note">{t.geminiNotListed}</p>}
        </>
      )}
      <label className="settings-rule-source">
        <input type="radio" name="gemini-model" checked={manual} onChange={() => onChoose(value, true)} />
        {t.geminiManual}
      </label>
      {manual && (
        <input className="text-input" type="text" aria-label={t.geminiManual} value={value} autoComplete="off"
          spellCheck={false} placeholder={t.geminiModelPlaceholder} aria-invalid={invalid}
          onChange={event => onChoose(event.target.value, true)} />
      )}
      {invalid && <p className="gemini-result" role="alert">{t.geminiModelInvalid}</p>}
    </div>
  );
}
