import {spawn} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {access, mkdir, mkdtemp, rename, rm, stat} from 'node:fs/promises';
import {homedir, tmpdir} from 'node:os';
import {delimiter, isAbsolute, join, resolve} from 'node:path';
import type {AzureResource, AzureSubscription, AzureTenant, AzureToken} from './contract.js';
import type {LoginProblem} from './panel-state.js';

const commonPaths = ['/opt/homebrew/bin/az', '/usr/local/bin/az', '/usr/bin/az', '/bin/az'];
const accountArgs = ['account', 'show', '--output', 'json', '--only-show-errors'];
const listArgs = ['account', 'list', '--all', '--output', 'json', '--only-show-errors'];
const profileDir = resolve(process.env.AZURE_CONFIG_DIR || join(homedir(), '.azure'));
const profileEnv = {AZURE_CONFIG_DIR: profileDir, AZURE_EXTENSION_USE_DYNAMIC_INSTALL: 'no'};
const loginEnv = {AZURE_CORE_LOGIN_EXPERIENCE_V2: 'off'};
const noBrowser = /found no browser in current environment|to sign in, use a web browser to open the page/i;
const loginRequired = /please run ['"`]?az login['"`]? to (?:setup account|log in)/i;

interface CliExecutable {path: string; version: string}

export type CliCheck =
  | {kind: 'missing' | 'invalid-path' | 'unsupported-platform' | 'cli-error' | 'unsupported-account'}
  | ({kind: 'signed-out'} & CliExecutable)
  | ({kind: 'verified'; identity: string; tenantId: string | undefined} & CliExecutable);

type RunResult = {kind: 'exited'; code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string}
  | {kind: 'error' | 'browser-unavailable' | 'timed-out'};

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

function run(path: string, args: string[], signal: AbortSignal, {browserLogin = false, configDir = profileDir} = {}) {
  signal.throwIfAborted();
  return new Promise<RunResult>((resolve, reject) => {
    const child = spawn(path, args, {
      shell: false,
      detached: true,
      env: {...process.env, ...profileEnv, AZURE_CONFIG_DIR: configDir, ...(browserLogin && loginEnv)},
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
    function fail(kind: 'error' | 'browser-unavailable' | 'timed-out') {
      if (finish(true)) resolve({kind});
    }
    function abort() {
      if (finish(true)) reject(signal.reason);
    }
    function collect(chunks: Buffer[]) {
      let tail = '';
      return (chunk: Buffer) => {
        if (finished) return;
        size += chunk.length;
        if (size > 1024 * 1024) return fail('error');
        chunks.push(chunk);
        if (browserLogin) {
          const text = tail + chunk.toString('utf8');
          // Do not wait on Azure CLI's automatic device-code flow or relay its output.
          if (noBrowser.test(text)) return fail('browser-unavailable');
          tail = text.slice(-128);
        }
      };
    }
    const timer = setTimeout(() => fail('timed-out'), browserLogin ? 5 * 60_000 : 15_000);
    child.stdout.on('data', collect(stdout));
    child.stderr.on('data', collect(stderr));
    child.once('error', () => fail('error'));
    child.once('close', (code, signal) => {
      if (finish(false)) resolve({kind: 'exited', code, signal, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8')});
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
    if (!validPathSetting(candidate)) continue;
    const found = await executable(candidate);
    signal.throwIfAborted();
    if (found) {
      path = candidate;
      break;
    }
  }
  if (!path) return {kind: configured ? 'invalid-path' : 'missing'};
  const versionResult = await run(path, ['--version'], signal);
  const version = versionResult.kind === 'exited' && versionResult.code === 0 && /^azure-cli[ \t]+(\d+\.\d+\.\d+(?:[-+.]\w{1,20})?)(?:[ \t]+\*)?[ \t\r]*$/m.exec(versionResult.stdout)?.[1];
  if (!version) return {kind: 'cli-error'};

  return checkAccount({path, version}, signal);
}

function parseCliUser(user: unknown) {
  if (!user || typeof user !== 'object' || !('type' in user)
    || !('name' in user) || typeof user.name !== 'string' || !user.name.trim()) return undefined;
  // The CLI subscription cache exposes a username, not an Entra principal ID.
  const identity = user.type === 'user'
    ? createHash('sha256').update(user.name.trim().toLowerCase()).digest('hex') : undefined;
  return {identity};
}

export async function checkAccount({path, version}: CliExecutable, signal: AbortSignal, configDir?: string): Promise<CliCheck> {
  const account = await run(path, accountArgs, signal, {configDir});
  if (account.kind !== 'exited' || account.code === null) return {kind: 'cli-error'};
  if (account.code !== 0) {
    const signedOut = loginRequired.test(`${account.stderr}\n${account.stdout}`);
    return signedOut ? {kind: 'signed-out', path, version} : {kind: 'cli-error'};
  }
  try {
    const value: unknown = JSON.parse(account.stdout);
    if (!value || typeof value !== 'object' || !('id' in value) || typeof value.id !== 'string' || !value.id
      || !('tenantId' in value) || typeof value.tenantId !== 'string' || !value.tenantId
      || !('user' in value) || !('environmentName' in value)) return {kind: 'cli-error'};
    const user = parseCliUser(value.user);
    if (!user) return {kind: 'cli-error'};
    // The CLI's homeTenantId also describes the subscription, not the user.
    const identity = value.environmentName === 'AzureCloud' && user.identity;
    return identity ? {kind: 'verified', path, version, identity, tenantId: normalizeGuid(value.tenantId)} : {kind: 'unsupported-account'};
  } catch {
    return {kind: 'cli-error'};
  }
}

export function normalizeGuid(value: unknown): string | undefined {
  return typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value)
    ? value.toLowerCase() : undefined;
}

const tokenAudiences = {
  arm: 'https://management.azure.com/',
  'cognitive-services': 'https://cognitiveservices.azure.com',
} satisfies Record<AzureResource, string>;

export function isTokenResource(value: unknown): value is AzureResource {
  return typeof value === 'string' && Object.hasOwn(tokenAudiences, value);
}

type TokenResult = {token: AzureToken} | {code: 'signed-out' | 'reauth-required' | 'no-access-in-tenant' | 'cli-error'};

export async function acquireToken(path: string, tenantId: string, resource: AzureResource, signal: AbortSignal, configDir?: string): Promise<TokenResult> {
  const result = await run(path, [
    'account', 'get-access-token', '--tenant', tenantId, '--resource', tokenAudiences[resource], '--output', 'json', '--only-show-errors',
  ], signal, {configDir});
  if (result.kind !== 'exited' || result.code === null) return {code: 'cli-error'};
  if (result.code !== 0) {
    const output = `${result.stderr}\n${result.stdout}`;
    if (/\bAADSTS(?:50020|500011|90072)\b/i.test(output)) return {code: 'no-access-in-tenant'};
    if (/\b(?:AADSTS(?:50076|50079|50078|53003|700082|70043|50173)|interaction_required)\b/i.test(output)) {
      return {code: 'reauth-required'};
    }
    if (loginRequired.test(output)) return {code: 'signed-out'};
    return {code: 'cli-error'};
  }
  let value: unknown;
  try { value = JSON.parse(result.stdout); } catch { return {code: 'cli-error'}; }
  if (!value || typeof value !== 'object' || !('tenant' in value) || normalizeGuid(value.tenant) !== tenantId
    || !('tokenType' in value) || value.tokenType !== 'Bearer'
    || !('accessToken' in value) || typeof value.accessToken !== 'string' || !/^[A-Za-z0-9._~+/-]+=*$/.test(value.accessToken)
    || !('expires_on' in value) || typeof value.expires_on !== 'number') return {code: 'cli-error'};
  const expiresAt = value.expires_on * 1000;
  if (!Number.isSafeInteger(value.expires_on) || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) {
    return {code: 'cli-error'};
  }
  return {token: Object.freeze({value: value.accessToken, expiresAt, tenantId, resource})};
}

export async function listInventory(path: string, identity: string, signal: AbortSignal): Promise<AzureTenant[] | undefined> {
  const result = await run(path, listArgs, signal);
  if (result.kind !== 'exited' || result.code !== 0) return undefined;
  let rows: unknown;
  try { rows = JSON.parse(result.stdout); } catch { return undefined; }
  if (!Array.isArray(rows)) return undefined;
  const tenants = new Map<string, Map<string, AzureSubscription>>();
  for (const row of rows as unknown[]) {
    if (!row || typeof row !== 'object' || !('state' in row) || row.state !== 'Enabled'
      || !('cloudName' in row) || row.cloudName !== 'AzureCloud'
      || !('user' in row) || parseCliUser(row.user)?.identity !== identity) continue;
    const tenantId = 'tenantId' in row && normalizeGuid(row.tenantId);
    const subscriptionId = 'id' in row && normalizeGuid(row.id);
    const name = 'name' in row && typeof row.name === 'string' ? row.name : undefined;
    if (!tenantId || !subscriptionId) continue;
    // Azure CLI can represent tenant-only logins as synthetic subscriptions.
    if (subscriptionId === tenantId && name === 'N/A(tenant level account)') continue;
    let subscriptions = tenants.get(tenantId);
    if (!subscriptions) tenants.set(tenantId, subscriptions = new Map());
    if (!subscriptions.has(subscriptionId)) subscriptions.set(subscriptionId, {
      subscriptionId,
      ...(name?.trim() && {subscriptionName: name}),
    });
  }
  return Array.from(tenants, ([tenantId, subscriptions]) => ({tenantId, subscriptions: [...subscriptions.values()]}));
}

export async function loginCli(configured: string, signal: AbortSignal): Promise<{cli: CliCheck; problem?: LoginProblem}> {
  const cli = await inspectCli(configured, signal);
  if (cli.kind !== 'signed-out') return {cli, problem: 'profile-unverified'};
  const inventory = await run(cli.path, listArgs, signal);
  if (inventory.kind !== 'exited' || inventory.code !== 0) return {cli, problem: 'profile-unverified'};
  let subscriptions: unknown;
  try { subscriptions = JSON.parse(inventory.stdout); } catch { /* Fail closed. */ }
  if (!Array.isArray(subscriptions)) return {cli, problem: 'profile-unverified'};
  if (subscriptions.length) return {cli, problem: 'profile-not-empty'};

  const problem = await browserSignIn(cli.path, ['login', '--output', 'none'], signal);
  if (problem) return {cli, problem};
  const verified = await checkAccount(cli, signal);
  return verified.kind === 'verified' ? {cli: verified} : {cli, problem: 'failed'};
}

async function browserSignIn(path: string, args: string[], signal: AbortSignal, configDir?: string): Promise<LoginProblem | undefined> {
  const login = await run(path, args, signal, {browserLogin: true, configDir});
  if (login.kind === 'browser-unavailable' || login.kind === 'timed-out') return login.kind;
  if (login.kind !== 'exited') return 'failed';
  if (login.code === 0) return undefined;
  const cancelled = login.signal === 'SIGINT' || login.code === 130
    || /\b(?:user (?:has )?cancell?ed|authentication (?:was )?cancell?ed|keyboardinterrupt)\b/i.test(`${login.stderr}\n${login.stdout}`);
  return cancelled ? 'cancelled' : 'failed';
}

export interface TenantProfile {root: string; configDir: string}

export async function createTenantProfile(): Promise<TenantProfile> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-azure-tenant-'));
  const profile = {root, configDir: join(root, 'sign-in')};
  try {
    await mkdir(profile.configDir, {mode: 0o700});
    return profile;
  } catch (error) {
    removeTenantProfile(profile);
    throw error;
  }
}

export function removeTenantProfile(profile?: TenantProfile) {
  if (profile) void rm(profile.root, {recursive: true, force: true}).catch(() => {});
}

export async function retireTenantCommand(profile: TenantProfile): Promise<TenantProfile> {
  const configDir = join(profile.root, randomUUID());
  await rename(profile.configDir, configDir);
  return {...profile, configDir};
}

function tenantLoginArgs(tenantId: string, deviceCode = false) {
  return ['login', '--tenant', tenantId, '--allow-no-subscriptions', ...(deviceCode ? ['--use-device-code'] : []), '--output', 'none'];
}

export function loginTenant(path: string, tenantId: string, profile: TenantProfile, signal: AbortSignal) {
  return browserSignIn(path, tenantLoginArgs(tenantId), signal, profile.configDir);
}

export function terminalTenantCommand(path: string, tenantId: string, {configDir}: TenantProfile) {
  const dir = shellQuote(configDir);
  const environment = Object.entries({...profileEnv, AZURE_CONFIG_DIR: configDir, ...loginEnv})
    .map(([key, value]) => `${key}=${shellQuote(value)}`).join(' ');
  const args = tenantLoginArgs(tenantId, true).map(shellQuote).join(' ');
  return `test -d ${dir} && ${environment} ${shellQuote(path)} ${args}`;
}

function shellQuote(value: string) {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function terminalLoginCommand(path: string): string {
  const environment = Object.entries({...profileEnv, ...loginEnv}).map(([key, value]) => `${key}=${shellQuote(value)}`).join(' ');
  const az = `${environment} ${shellQuote(path)}`;
  // Recheck immediately before running login; the profile can change after the command is shown.
  const script = `if subscriptions=$(${az} ${listArgs.join(' ')}) && [ "$subscriptions" = '[]' ]; then ${az} login --use-device-code --output none; else printf '%s\\n' 'Cannot confirm an empty Azure CLI profile. Check Azure CLI and choose Connect if already signed in.' >&2; exit 1; fi`;
  return `/bin/sh -c ${shellQuote(script)}`;
}
