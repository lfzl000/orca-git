import type { OrcaWorkerApi } from 'orca/worker';
import type { UserPrefs } from '../shared/types.js';

const slot = 'gemini-api-key';
const unavailable = 'Orca 加密存储不可用，请检查系统钥匙串或使用 GEMINI_API_KEY 环境变量。';

export function geminiInput(value: unknown): string | undefined {
  if (value === undefined || value === '') return value;
  if (typeof value !== 'string' || !value.trim() || value.length > 1024 || /[^\x21-\x7e]/.test(value.trim())) {
    throw new Error('请检查 Gemini API Key，不要包含空格或换行。如需删除，请点击清除密钥。');
  }
  return value.trim();
}

// The panel receives status flags only. Secret values stay within the worker
// and the host's credential store. Never include raw host errors in replies.
export class GeminiKeys {
  constructor(private readonly host: OrcaWorkerApi['host']) {}

  private async available(): Promise<boolean> {
    try {
      return (await this.host.call('secrets.protection')).status === 'os-keyring';
    } catch { return false; }
  }

  private async read(): Promise<string | undefined> {
    try {
      const {value} = await this.host.call('secrets.get', {key:slot});
      return value?.trim() || undefined;
    } catch { throw new Error(unavailable); }
  }

  async flags(): Promise<Partial<UserPrefs>> {
    const hasGeminiEnvKey = Boolean(process.env.GEMINI_API_KEY?.trim());
    if (await this.available()) {
      try {
        return {hasGeminiEnvKey, hasGeminiKey:Boolean(await this.read()), geminiStorageUnavailable:false};
      } catch { /* A locked keyring must not block unrelated Git actions. */ }
    }
    return {hasGeminiEnvKey, hasGeminiKey:false, geminiStorageUnavailable:true};
  }

  async saved(): Promise<string | undefined> {
    if (!await this.available()) return undefined;
    try { return await this.read(); }
    catch (error) {
      if (process.env.GEMINI_API_KEY?.trim()) return undefined;
      throw error;
    }
  }

  private async write(value: string | undefined): Promise<void> {
    try {
      if (value) await this.host.call('secrets.set', {key:slot, value});
      else await this.host.call('secrets.delete', {key:slot});
    } catch { throw new Error('无法更新 Gemini 密钥，请检查 Orca 的加密存储权限。'); }
  }

  // Apply the secret only after all ordinary settings have been validated.
  // Restore the previous credential if writing those settings fails.
  async update(value: string, savePrefs: () => UserPrefs): Promise<UserPrefs> {
    if (!await this.available()) throw new Error(unavailable);
    const previous = await this.read();
    await this.write(value);
    try { return savePrefs(); }
    catch {
      await this.write(previous);
      throw new Error('保存设置失败，已还原 Gemini 密钥。');
    }
  }
}
