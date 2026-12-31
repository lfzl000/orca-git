// Orca runs stdio from an arbitrary workspace. Resolve the installed, approved
// bundle from Orca's data directory, never from the workspace or the network.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';

const home = homedir();
const env = process.env;
const data = env.ORCA_USER_DATA_PATH || (process.platform === 'darwin'
  ? join(home, 'Library', 'Application Support', 'orca')
  : process.platform === 'win32'
    ? join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'orca')
    : join(env.XDG_CONFIG_HOME || join(home, '.config'), 'orca'));
if (!isAbsolute(data)) throw Error('Expected an absolute Orca data directory');
const root = join(data, 'plugins', 'lfzl000.git-sessions');
const current = readFileSync(join(root, 'current'), 'utf8').trim();
if (!/^[a-f0-9]{64}$/.test(current)) throw Error('Invalid Orca Git install');
const file = join(root, current, 'plugin', 'server.mjs');
if (createHash('sha256').update(readFileSync(file)).digest('hex') !== 'SERVER_SHA256')
  throw Error('Orca Git version changed. Restart the agent to reload its MCP settings.');
await import(pathToFileURL(file).href);
