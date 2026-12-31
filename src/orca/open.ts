import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const pluginKey = process.env.ORCA_GIT_PLUGIN_KEY || 'local.git-sessions';

export function orcaCli() {
  return process.env.ORCA_GIT_CLI || process.env.ORCA_CLI_COMMAND || (process.platform === 'linux' ? 'orca-ide' : 'orca');
}

async function openView(target: '--panel' | '--editor', value: string) {
  const cli = orcaCli();
  try {
    const { stdout } = await promisify(execFile)(cli, ['plugin','open',pluginKey,target,value,'--json'],
      { timeout: 10_000, maxBuffer: 32_768 });
    if (JSON.parse(stdout).ok) return;
  } catch { /* Don't pass CLI command arguments through to the UI. */ }
  throw new Error(target === '--editor' ? '无法在主工作区打开 Orca Git，请检查插件是否已更新。'
    : '请先在 Orca 中打开工作区，再点击右侧的 Orca Git。');
}

export function openWorkspace(file: string) {
  return openView('--editor', file);
}

export async function openPanel() {
  await openView('--panel', 'git');
  return '已打开 Orca Git 面板';
}
