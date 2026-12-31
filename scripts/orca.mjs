import { spawnSync } from 'node:child_process';
const bin = process.env.ORCA_CLI_COMMAND || (process.env.ORCA_DEV_REPO_ROOT ? 'orca-dev' : process.platform === 'linux' ? 'orca-ide' : 'orca');
const result = spawnSync(bin, process.argv.slice(2), {stdio: 'inherit'});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
