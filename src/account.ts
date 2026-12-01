import {randomUUID} from 'node:crypto';
import {inspectCli, type CliCheck} from './cli.js';
import {AZURE_AUTH_CONTRACT_VERSION, type AzureAuthErrorCode, type AzureSession} from './contract.js';
import type {AccountStatus} from './panel-state.js';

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

type Change = {kind: 'connect' | 'disconnect'} | {kind: 'path'; azPath: string};

function sessionError(code: AzureAuthErrorCode, message: string) {
  return Object.assign(new Error(message), {name: 'AzureAuthError', code});
}

function createSession() {
  const lifetime = new AbortController();
  const ended = sessionError('session-ended', 'The Azure connection has ended.');
  const unavailable = async (signal: AbortSignal): Promise<never> => {
    lifetime.signal.throwIfAborted();
    signal.throwIfAborted();
    throw sessionError('cli-error', 'This Azure Account release does not provide inventory or tokens.');
  };
  const session: AzureSession = Object.freeze({
    id: randomUUID(),
    signal: lifetime.signal,
    inventory: unavailable,
    getToken: (_tenantId: string, _resource: string, signal: AbortSignal) => unavailable(signal),
    invalidateToken: () => {},
  });
  return {session, end: () => lifetime.abort(ended)};
}

export function createAccount(options: AccountOptions) {
  let settings = options.read();
  let enabled = settings.connection === 'enabled';
  let generation = new AbortController();
  let active: (ReturnType<typeof createSession> & {path: string; identity: string}) | undefined;
  let check: Promise<CliCheck> | undefined;
  let writes = Promise.resolve();
  let pending = 0;
  let persisting = false;
  let disposed = false;

  function publish(result?: Extract<CliCheck, {kind: 'verified'}>) {
    if (result ? active?.path === result.path && active.identity === result.identity : !active) return;
    const previous = active;
    const next = result && {...createSession(), path: result.path, identity: result.identity};
    active = next;
    previous?.end();
    // Abort listeners can run synchronously and initiate another transition.
    if (active === next) options.changed(next?.session);
  }

  function retire() {
    generation.abort();
    generation = new AbortController();
    check = undefined;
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
      publish(enabled && result.kind === 'verified' ? result : undefined);
      return result;
    }).finally(() => {
      if (!signal.aborted) check = undefined;
    });
  }

  async function status(): Promise<AccountStatus> {
    while (!disposed) {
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

  function view(result: CliCheck): AccountStatus {
    return {
      azPath: settings.azPath,
      connected: active !== undefined,
      wantsConnection: enabled,
      writable: options.writable(),
      cli: result.kind === 'verified' ? 'ready' : result.kind,
      ...('path' in result && {executable: {path: result.path, version: result.version}}),
    };
  }

  async function change(action: Change): Promise<AccountStatus> {
    if (disposed || !options.writable()) throw new SettingsUnavailable();
    sync();
    pending++;
    retire();
    const {signal} = generation;
    if (action.kind !== 'connect') enabled = false;
    let failedConnect: CliCheck | undefined;
    const write = writes.then(async () => {
      signal.throwIfAborted();
      const path = settings.azPath;
      if (action.kind === 'connect') {
        const result = await inspectCli(path, signal);
        sync();
        signal.throwIfAborted();
        if (result.kind !== 'verified') {
          failedConnect = result;
          return;
        }
      }
      const connection = action.kind === 'connect' ? 'enabled' : 'disconnected';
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

  function recheck() {
    sync();
    if (!disposed && !pending && enabled) void inspect().catch(() => {});
  }

  return {
    service: {contractVersion: AZURE_AUTH_CONTRACT_VERSION, current: () => active?.session},
    status,
    change,
    recheck,
    dispose() {
      disposed = true;
      retire();
    },
  };
}
