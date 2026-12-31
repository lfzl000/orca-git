import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import './styles.css';

async function mount(rootEl: HTMLElement) {
  // Orca restores the editor's tab state with the first document. The empty
  // file is only a tab anchor, so never apply edits to it.
  const editor = window.orca?.document;
  if (editor) await editor.get().catch(() => undefined);
  createRoot(rootEl).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
}

const rootEl = document.getElementById('root');
if (rootEl) void mount(rootEl);
