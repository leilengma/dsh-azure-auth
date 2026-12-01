import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {access, stat} from 'node:fs/promises';
import {delimiter, isAbsolute, join} from 'node:path';

const commonPaths = ['/opt/homebrew/bin/az', '/usr/local/bin/az', '/usr/bin/az', '/bin/az'];
const accountArgs = ['account', 'show', '--output', 'json', '--only-show-errors'];

export type CliCheck =
  | {kind: 'missing' | 'invalid-path' | 'unsupported-platform' | 'cli-error' | 'signed-out' | 'unsupported-account'}
  | {kind: 'verified'; path: string; version: string; identity: string};

export function validPathSetting(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 4096
    && !/[\x00-\x1f\x7f]/.test(value) && (value === '' || isAbsolute(value));
}

async function executable(path: string): Promise<boolean> {
  try {
    if (!(await stat(path)).isFile()) return false;
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function run(path: string, args: string[], signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<{code: number | null; stdout: string; stderr: string} | undefined>((resolve, reject) => {
    const child = spawn(path, args, {
      shell: false,
      detached: true,
      env: {...process.env, AZURE_EXTENSION_USE_DYNAMIC_INSTALL: 'no'},
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let size = 0;
    let finished = false;

    function finish(stop: boolean): boolean {
      if (finished) return false;
      finished = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      if (stop && child.pid !== undefined) {
        // Unix launchers may spawn Python without exec'ing it.
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Already exited. */ }
        child.stdout.destroy();
        child.stderr.destroy();
      }
      return true;
    }
    function fail() {
      if (finish(true)) resolve(undefined);
    }
    function abort() {
      if (finish(true)) reject(signal.reason);
    }
    function collect(chunks: Buffer[]) {
      return (chunk: Buffer) => {
        if (finished) return;
        size += chunk.length;
        if (size > 1024 * 1024) fail();
        else chunks.push(chunk);
      };
    }
    const timer = setTimeout(fail, 15_000);
    child.stdout.on('data', collect(stdout));
    child.stderr.on('data', collect(stderr));
    child.once('error', fail);
    child.once('close', code => {
      if (finish(false)) resolve({code, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8')});
    });
    signal.addEventListener('abort', abort, {once: true});
  });
}

export async function inspectCli(configured: string, signal: AbortSignal): Promise<CliCheck> {
  signal.throwIfAborted();
  if (process.platform !== 'darwin' && process.platform !== 'linux') return {kind: 'unsupported-platform'};
  if (!validPathSetting(configured)) return {kind: 'invalid-path'};
  const candidates = configured ? [configured] : new Set([
    ...(process.env.PATH ?? '').split(delimiter).filter(isAbsolute).map(dir => join(dir, 'az')),
    ...commonPaths,
  ]);
  let path: string | undefined;
  for (const candidate of candidates) {
    const found = await executable(candidate);
    signal.throwIfAborted();
    if (found) {
      path = candidate;
      break;
    }
  }
  if (!path) return {kind: configured ? 'invalid-path' : 'missing'};
  const versionResult = await run(path, ['--version'], signal);
  const version = versionResult?.code === 0 && /^azure-cli[ \t]+(\d+\.\d+\.\d+(?:[-+.]\w{1,20})?)(?:[ \t]+\*)?[ \t\r]*$/m.exec(versionResult.stdout)?.[1];
  if (!version) return {kind: 'cli-error'};

  const account = await run(path, accountArgs, signal);
  if (!account || account.code === null) return {kind: 'cli-error'};
  if (account.code !== 0) {
    const signedOut = /please run ['"`]?az login['"`]? to (?:setup account|log in)/i.test(`${account.stderr}\n${account.stdout}`);
    return {kind: signedOut ? 'signed-out' : 'cli-error'};
  }
  try {
    const value: unknown = JSON.parse(account.stdout);
    if (!value || typeof value !== 'object' || !('id' in value) || typeof value.id !== 'string' || !value.id
      || !('tenantId' in value) || typeof value.tenantId !== 'string' || !value.tenantId
      || !('user' in value) || !value.user || typeof value.user !== 'object'
      || !('name' in value.user) || typeof value.user.name !== 'string' || !value.user.name.trim()
      || !('type' in value.user) || !('environmentName' in value)) return {kind: 'cli-error'};
    if (value.user.type !== 'user' || value.environmentName !== 'AzureCloud') return {kind: 'unsupported-account'};
    const homeTenant = 'homeTenantId' in value && typeof value.homeTenantId === 'string' ? value.homeTenantId.toLowerCase() : '';
    // Do not bind the session to the selected subscription or its tenant.
    const identity = createHash('sha256').update(JSON.stringify([
      value.user.name.trim().toLowerCase(), homeTenant,
    ])).digest('hex');
    return {kind: 'verified', path, version, identity};
  } catch {
    return {kind: 'cli-error'};
  }
}
