import {randomUUID} from 'node:crypto';
import {acquireToken, checkAccount, inspectCli, isTokenResource, listInventory, loginCli, normalizeGuid, terminalLoginCommand, type CliCheck} from './cli.js';
import {AZURE_AUTH_CONTRACT_VERSION, isAzureAuthError, type AzureAuthErrorCode, type AzureResource, type AzureSession, type AzureToken} from './contract.js';
import type {AccountStatus, LoginProblem} from './panel-state.js';

export interface AccountSettings {
  azPath: string;
  connection: 'first-use' | 'enabled' | 'disconnected';
}

export class SettingsUnavailable extends Error {}
export class ChangeSuperseded extends Error {}

interface AccountOptions {
  read(): AccountSettings;
  writable(): boolean;
  save(patch: Partial<AccountSettings>): Promise<void>;
  changed(session: AzureSession | undefined): void;
}

type Change = {kind: 'connect' | 'disconnect' | 'login' | 'check-terminal-login'} | {kind: 'path'; azPath: string};
type SignIn = {kind: 'running'} | {kind: 'failed'; problem: LoginProblem; terminalPath?: string};

function sessionError(code: AzureAuthErrorCode, message: string, tenantId?: string) {
  return Object.assign(new Error(message), {name: 'AzureAuthError', code, ...(tenantId && {tenantId})});
}

type VerifiedCli = Extract<CliCheck, {kind: 'verified'}>;
const tokenKey = (tenantId: string, resource: AzureResource) => `${tenantId}:${resource}`;

function waitForToken(work: Promise<AzureToken>, signal: AbortSignal): Promise<AzureToken> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, {once: true});
    void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

export function createAccount(options: AccountOptions) {
  let settings = options.read();
  let enabled = settings.connection === 'enabled';
  let generation = new AbortController();
  let active: (ReturnType<typeof createSession> & {path: string; identity: string}) | undefined;
  let check: Promise<CliCheck> | undefined;
  let signIn: SignIn | undefined;
  let writes = Promise.resolve();
  let pending = 0;
  let persisting = false;
  let disposed = false;

  function createSession(cli: VerifiedCli) {
    const lifetime = new AbortController();
    const ended = sessionError('session-ended', 'The Azure connection has ended.');
    const tokens = new Map<string, AzureToken>();
    const requests = new Map<string, Promise<AzureToken>>();
    let precheck: Promise<void> | undefined;

    async function verify(signal: AbortSignal) {
      const result = await checkAccount(cli, signal);
      sync();
      signal.throwIfAborted();
      // An overlapping status check may have sampled a different account
      // even when this newer verification confirms the existing session.
      if (check) invalidateCheck();
      if (result.kind === 'cli-error') {
        tokens.clear();
        throw sessionError('cli-error', 'Could not verify the Azure CLI account.');
      }
      if (result.kind !== 'verified' || result.identity !== cli.identity) {
        publish(result.kind === 'verified' ? result : undefined);
        throw ended;
      }
    }

    async function readToken(key: string, tenantId: string, resource: AzureResource) {
      const {signal} = lifetime;
      // Account verification before cache lookup can be shared across Resources.
      await (precheck ??= verify(signal).finally(() => { precheck = undefined; }));
      signal.throwIfAborted();
      const cached = tokens.get(key);
      if (cached && cached.expiresAt - Date.now() > 5 * 60_000) return cached;
      tokens.delete(key);
      const result = await acquireToken(cli.path, tenantId, resource, signal);
      // This check needs to start after the CLI finishes, not join the precheck.
      await verify(signal);
      signal.throwIfAborted();
      if ('code' in result) throw sessionError(result.code, 'Could not acquire an Azure access token.', tenantId);
      if (result.token.expiresAt <= Date.now()) throw sessionError('cli-error', 'The Azure access token expired.', tenantId);
      tokens.set(key, result.token);
      return result.token;
    }

    const session: AzureSession = Object.freeze<AzureSession>({
      id: randomUUID(),
      signal: lifetime.signal,
      async inventory(caller) {
        sync();
        lifetime.signal.throwIfAborted();
        const signal = AbortSignal.any([lifetime.signal, caller]);
        await verify(signal);
        const inventory = await listInventory(cli.path, cli.identity, signal);
        await verify(signal);
        signal.throwIfAborted();
        if (!inventory) throw sessionError('cli-error', 'Could not read the Azure CLI subscription inventory.');
        return inventory;
      },
      async getToken(tenant, resource, caller) {
        sync();
        lifetime.signal.throwIfAborted();
        caller.throwIfAborted();
        const tenantId = normalizeGuid(tenant);
        if (!tenantId || !isTokenResource(resource)) {
          throw sessionError('invalid-request', 'Expected a tenant GUID and a supported Azure Resource.');
        }
        const signal = AbortSignal.any([lifetime.signal, caller]);
        const key = tokenKey(tenantId, resource);
        // Shared work belongs to the session, not to whichever Consumer arrived first.
        let work = requests.get(key);
        if (!work) {
          work = readToken(key, tenantId, resource).finally(() => requests.delete(key));
          requests.set(key, work);
        }
        try {
          return await waitForToken(work, signal);
        } finally {
          sync();
          signal.throwIfAborted();
        }
      },
      invalidateToken(token) {
        const key = tokenKey(token.tenantId, token.resource);
        if (tokens.get(key) === token) tokens.delete(key);
      },
    });
    return {
      session,
      end() {
        tokens.clear();
        requests.clear();
        lifetime.abort(ended);
      },
    };
  }

  function publish(result?: VerifiedCli) {
    if (result ? active?.path === result.path && active.identity === result.identity : !active) return;
    const previous = active;
    const next = result && {...createSession(result), path: result.path, identity: result.identity};
    active = next;
    previous?.end();
    // Abort listeners can run synchronously and initiate another transition.
    if (active === next) options.changed(next?.session);
  }

  function invalidateCheck() {
    generation.abort();
    generation = new AbortController();
    check = undefined;
  }

  function retire() {
    invalidateCheck();
    signIn = undefined;
    publish();
  }

  function sync() {
    if (disposed || persisting) return;
    const next = options.read();
    if (next.azPath === settings.azPath && next.connection === settings.connection) return;
    settings = next;
    enabled = next.connection === 'enabled';
    retire();
  }

  function inspect(): Promise<CliCheck> {
    const {signal} = generation;
    return check ??= inspectCli(settings.azPath, signal).then(result => {
      sync();
      signal.throwIfAborted();
      // A failed or cancelled sign-in needs an explicit Connect or terminal verification.
      publish(enabled && !signIn && result.kind === 'verified' ? result : undefined);
      return result;
    }).finally(() => {
      if (!signal.aborted) check = undefined;
    });
  }

  async function status(): Promise<AccountStatus> {
    while (!disposed) {
      sync();
      if (signIn?.kind === 'running') return view();
      const finished = writes;
      await finished;
      if (disposed || finished !== writes) continue;
      sync();
      const {signal} = generation;
      const result = await inspect().catch(error => {
        if (!signal.aborted) throw error;
      });
      if (!result || signal.aborted) continue;
      return view(result);
    }
    throw new SettingsUnavailable();
  }

  async function refresh(signal: AbortSignal): Promise<AccountStatus> {
    const next = await status();
    const session = active?.session;
    if (!next.connected) return next;
    if (!session || session.id !== next.connectionId) throw new ChangeSuperseded();
    try {
      const inventory = await session.inventory(signal);
      if (active?.session !== session) throw new ChangeSuperseded();
      return {...next, inventory};
    } catch (error) {
      if (active?.session !== session) throw new ChangeSuperseded();
      if (isAzureAuthError(error) && error.code === 'cli-error') return {...next, inventoryUnavailable: true};
      throw error;
    }
  }

  function view(result?: CliCheck): AccountStatus {
    return {
      azPath: settings.azPath,
      connected: active !== undefined,
      ...(active && {connectionId: active.session.id}),
      wantsConnection: enabled,
      writable: options.writable(),
      cli: result?.kind === 'verified' ? 'ready' : result?.kind ?? 'signed-out',
      ...(result && 'path' in result && {executable: {path: result.path, version: result.version}}),
      ...(signIn?.kind === 'running' && {signingIn: true}),
      ...(signIn?.kind === 'failed' && {
        loginProblem: signIn.problem,
        ...(signIn.terminalPath && {terminalCommand: terminalLoginCommand(signIn.terminalPath)}),
      }),
    };
  }

  async function change(action: Change): Promise<AccountStatus> {
    if (disposed || !options.writable()) throw new SettingsUnavailable();
    sync();
    if (signIn?.kind === 'running' && (action.kind === 'login' || action.kind === 'connect')) return view();
    const terminalPath = signIn?.kind === 'failed' ? signIn.terminalPath : undefined;
    if (action.kind === 'check-terminal-login' && !terminalPath) return status();
    pending++;
    retire();
    const {signal} = generation;
    const connecting = action.kind !== 'disconnect' && action.kind !== 'path';
    if (!connecting) enabled = false;
    if (action.kind === 'login') signIn = {kind: 'running'};
    let failedConnect: CliCheck | undefined;
    const write = writes.then(async () => {
      signal.throwIfAborted();
      if (connecting) {
        const path = settings.azPath;
        const {cli, problem} = action.kind === 'login' ? await loginCli(path, signal)
          : {cli: await inspectCli(path, signal), problem: undefined};
        sync();
        signal.throwIfAborted();
        // Verification is the commit point: cancellation can no longer interrupt settings persistence.
        signIn = undefined;
        if (problem || cli.kind !== 'verified' || (action.kind === 'check-terminal-login' && cli.path !== terminalPath)) {
          failedConnect = cli;
          if (problem) {
            signIn = {kind: 'failed', problem, terminalPath: cli.kind === 'signed-out'
              && (problem === 'browser-unavailable' || problem === 'timed-out' || problem === 'failed') ? cli.path : undefined};
          } else if (action.kind === 'check-terminal-login') {
            signIn = {kind: 'failed', problem: 'terminal-unverified', terminalPath};
          }
          return;
        }
      }
      const connection = connecting ? 'enabled' : 'disconnected';
      persisting = true;
      try {
        await options.save(action.kind === 'path' ? {azPath: action.azPath, connection} : {connection});
        settings = options.read();
        if (!signal.aborted) enabled = settings.connection === 'enabled';
      } finally {
        persisting = false;
      }
    }).finally(() => { pending--; });
    writes = write.catch(() => {});
    await write.catch(error => {
      if (disposed) throw new SettingsUnavailable();
      if (signal.aborted) throw new ChangeSuperseded();
      throw error;
    });
    if (disposed) throw new SettingsUnavailable();
    if (signal.aborted) throw new ChangeSuperseded();
    if (failedConnect) {
      enabled = settings.connection === 'enabled';
      return view(failedConnect);
    }
    return status();
  }

  function startLogin(): Promise<AccountStatus> {
    if (disposed || !options.writable()) throw new SettingsUnavailable();
    sync();
    if (active) return status();
    if (signIn?.kind !== 'running') {
      const work = change({kind: 'login'});
      const {signal} = generation;
      void work.catch(() => {
        if (!signal.aborted) signIn = {kind: 'failed', problem: 'failed'};
      });
    }
    return Promise.resolve(view());
  }

  function cancelLogin() {
    sync();
    if (signIn?.kind === 'running') {
      retire();
      signIn = {kind: 'failed', problem: 'cancelled'};
    }
    return status();
  }

  function recheck() {
    sync();
    if (!disposed && !pending && enabled && !signIn) void inspect().catch(() => {});
  }

  return {
    service: {contractVersion: AZURE_AUTH_CONTRACT_VERSION, current: () => active?.session},
    status,
    refresh,
    change,
    startLogin,
    cancelLogin,
    recheck,
    dispose() {
      disposed = true;
      retire();
    },
  };
}
