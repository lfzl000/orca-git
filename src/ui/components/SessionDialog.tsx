import React, { useState } from 'react';
import type { GenerationMode } from '../../shared/types';
import { useI18n } from '../i18n';
import { Modal } from './Controls';
import { DiffBody } from './DiffBody';

export interface SessionReview {
  sessionId: string;
  repoPath: string;
  title: string;
  token: string;
  files: string[];
  splitFiles: string[];
  message: string;
  diff: string;
}

export function SessionDialog({review, busy: saving, onConfirm, onClose, onGenerate, onCancelGeneration, generationMode}: {
  review: SessionReview;
  busy: boolean;
  onGenerate: () => Promise<string>;
  onCancelGeneration: () => void;
  generationMode: GenerationMode;
  onConfirm: (message: string) => Promise<void>;
  onClose: () => void;
}) {
  const {t} = useI18n();
  const [message, setMessage] = useState(review.message);
  const [error, setError] = useState('');
  const [generating, setGenerating] = useState(false);
  const busy = saving || generating;
  async function generate() {
    setGenerating(true);
    setError('');
    try { setMessage(await onGenerate()); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setGenerating(false); }
  }
  async function submit() {
    setError('');
    try { await onConfirm(message.trim()); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  }
  return <Modal label={t.changes.preview} busy={busy} onClose={onClose}>
    <div className="overlay__panel session-review">
      <div className="overlay__header">
        <strong className="diff-title">{t.changes.preview}</strong>
        <button className="btn btn-xs" type="button" disabled={busy} onClick={onClose}>{t.common.close}</button>
      </div>
      <div className="overlay__form">
        <div className="diff-title" title={review.sessionId}>{review.title}</div>
        <p className="overlay__note">{t.changes.scopeNote(review.files.length, review.splitFiles.length)}</p>
      </div>
      <DiffBody diffText={review.diff} loading={false} />
      <div className="overlay__form">
        <textarea className="commit-textarea" rows={3} aria-label={t.changes.isolate}
          value={message} disabled={busy} onChange={e => setMessage(e.target.value)} />
        {generationMode === 'orca' && <p className="overlay__note">{t.generation.visible}</p>}
        {error && <p className="session-error" role="alert">{error}</p>}
      </div>
      <div className="overlay__footer">
        {generating
          ? <button className="btn btn-sm" onClick={onCancelGeneration}>{t.commitBox.cancelGeneration}</button>
          : <button className="btn btn-sm" disabled={busy} title={t.commitBox.aiDraftTitle(t.generation.labels[generationMode])}
              onClick={() => void generate()}>{t.commitBox.aiDraft}</button>}
        <button className="btn btn-sm btn-primary" disabled={!message.trim() || busy}
          onClick={() => void submit()}>{saving ? t.common.loading : t.changes.submit}</button>
      </div>
    </div>
  </Modal>;
}
