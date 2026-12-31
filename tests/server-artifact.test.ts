import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TOOL_DEFINITIONS } from '../src/server/tools.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('server artifact is not stale', () => {
  const distServer = path.join(ROOT, 'dist', 'server.mjs');
  const hasDist = fs.existsSync(distServer);

  it('builds every declared tool into dist/server.mjs', () => {
    if (!hasDist) {
      // A fresh checkout cannot have dist/ until `npm run build`; the guard is
      // about a stale artifact, not a missing one.
      return;
    }
    const built = fs.readFileSync(distServer, 'utf8');
    const missing = TOOL_DEFINITIONS.map((tool) => tool.name).filter(
      (name) => !built.includes(name),
    );
    expect(
      missing,
      'These tools are declared in src/server/tools.ts but absent from dist/server.mjs, ' +
        'so the panel calling them fails with `tool "..." not found`. Run `npm run build`.',
    ).toEqual([]);
  });

});

describe('declared tools stay unique and app-scoped where expected', () => {
  it('has no duplicate tool names', () => {
    const names = TOOL_DEFINITIONS.map((tool) => tool.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it('marks the panel-only tools as app-visible', () => {
    // A tool the panel calls but the model cannot see must declare app
    // visibility; the reverse would leak UI plumbing into the model's toolset.
    const appOnly = [
      'app_commit_log',
      'app_commit_summary',
      'app_commit_file_diff',
      'app_revert_commit',
      'app_reset_commit',
      'app_preview_reset',
      'app_create_tag',
    ];
    for (const name of appOnly) {
      const tool = TOOL_DEFINITIONS.find((entry) => entry.name === name);
      expect(tool, `${name} is missing from TOOL_DEFINITIONS`).toBeTruthy();
      const visibility = (tool?._meta as { ui?: { visibility?: string[] } } | undefined)?.ui
        ?.visibility;
      expect(visibility, `${name} should be app-visible`).toEqual(['app']);
    }
  });
});
