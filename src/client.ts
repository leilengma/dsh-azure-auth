import {createElement as h, useEffect, useState, type ComponentType, type FormEvent} from 'react';
import {AZURE_AUTH_PANEL} from './contract.js';
import {
  accountApi, accountMethods, type AccountAction, type AccountStatus, type LoginProblem, type TenantRecoveryRequest,
} from './panel-state.js';

const label = 'Azure Account';
type Slot =
  | {name: 'main'; key: string}
  | {name: 'sidebar.panellist'; id: string; label(): string};

interface ClientContext {
  slots: {
    inject(name: Slot['name'], setup: () => () => void): void;
    register(slot: Slot, component: ComponentType): () => void;
  };
}

export const inject = ['slots'];

const settingsUnavailable = 'Azure Account settings are unavailable. Check that the Harness profile is writable and contains one azure-auth entry, then check again.';
const guidance: Record<AccountStatus['cli'], string> = {
  'missing': 'Azure CLI was not found. Install Azure CLI on the Harness host or set its absolute path below.',
  'invalid-path': 'The configured Azure CLI path is not executable. Correct it or clear it to search absolute PATH entries and common locations.',
  'unsupported-platform': 'Azure Account requires a directly executable Azure CLI on macOS or Linux.',
  'cli-error': 'Could not verify Azure CLI. On the Harness host, check az --version and az account show, then try again.',
  'signed-out': 'Azure CLI is signed out. Choose Sign in to open a browser on the Harness host.',
  'unsupported-account': 'Sign in to Azure CLI with a user account in Azure public cloud, then choose Connect.',
  'ready': '',
};

const loginGuidance: Record<LoginProblem, string> = {
  'profile-unverified': 'Could not confirm an empty Azure CLI profile. Check Azure CLI and choose Connect if already signed in.',
  'profile-not-empty': 'Azure CLI still has subscriptions. Sign-in was blocked to protect your default subscription.',
  'browser-unavailable': 'Azure CLI could not open a browser on the Harness host.',
  'timed-out': 'Browser sign-in timed out.',
  'cancelled': 'Sign-in cancelled.',
  'failed': 'Azure CLI sign-in could not be verified.',
  'terminal-unverified': 'Could not verify sign-in in the selected Azure CLI profile.',
  'identity-changed': 'Disconnected because tenant sign-in used a different Azure account. Connect again with the intended account.',
};

class PanelRequestError extends Error {}

const changeSuperseded = 'Another Azure Account change took precedence. Choose Refresh to see the current connection.';

type RecoveryAction = 'recover-tenant' | 'check-terminal-recovery';

async function request(action: AccountAction, options?: {body?: {azPath: string} | TenantRecoveryRequest; signal?: AbortSignal}): Promise<AccountStatus> {
  const response = await fetch(`${accountApi}/${action}`, {
    method: accountMethods[action],
    signal: options?.signal,
    ...(options?.body && {
      headers: {'content-type': 'application/json'},
      body: JSON.stringify(options.body),
    }),
  });
  if (!response.ok) {
    throw new PanelRequestError(response.status === 503 ? settingsUnavailable
      : response.status === 400 && action === 'az-path' ? 'Enter an absolute path to the executable, or leave it blank.'
      : response.status === 409 ? changeSuperseded
      : 'Could not reach Azure Account. Check that the plugin is enabled, then try again.');
  }
  const status: AccountStatus = await response.json();
  if (action === 'refresh' && status.connected) {
    // The host may have ended the session while this response was in transit.
    const current = await request('status', {signal: options?.signal});
    if (!status.connectionId || status.connectionId !== current.connectionId) {
      throw new PanelRequestError(changeSuperseded);
    }
    return {...status, tenantRecovery: current.tenantRecovery};
  }
  return status;
}

function AccountPanel() {
  const [status, setStatus] = useState<AccountStatus>();
  const [path, setPath] = useState('');
  const [error, setError] = useState('');
  const [action, setAction] = useState<AccountAction | undefined>('refresh');
  const recovering = status?.tenantRecovery?.some(tenant => tenant.running) === true;
  const polling = !action && (status?.signingIn ? 'login' : recovering ? 'recovery' : undefined);

  function update(next: AccountStatus, keepInventory = false) {
    setStatus(previous => keepInventory && previous?.connectionId === next.connectionId && next.connected
      ? {...next, inventory: previous?.inventory, inventoryUnavailable: previous?.inventoryUnavailable}
      : next);
    setPath(next.azPath);
  }

  useEffect(() => {
    const controller = new AbortController();
    void request('refresh', {signal: controller.signal}).then(next => {
      if (!controller.signal.aborted) update(next);
    }, error => {
      if (!controller.signal.aborted) setError(error instanceof PanelRequestError ? error.message
        : 'Could not load Azure Account. Check that the plugin is enabled, then try again.');
    }).finally(() => {
      if (!controller.signal.aborted) setAction(undefined);
    });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!polling) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    function poll() {
      timer = setTimeout(async () => {
        try {
          const recoveryPoll = polling === 'recovery';
          const next = await request(recoveryPoll ? 'status' : 'refresh', {signal: controller.signal});
          if (controller.signal.aborted) return;
          update(next, recoveryPoll);
          setError('');
          if (next.signingIn || next.tenantRecovery?.some(tenant => tenant.running)) poll();
        } catch {
          if (controller.signal.aborted) return;
          setError('Could not check the sign-in. Retrying…');
          poll();
        }
      }, 500);
    }
    poll();
    return () => { clearTimeout(timer); controller.abort(); };
  }, [polling]);

  async function run(nextAction: AccountAction, recovery?: TenantRecoveryRequest) {
    setAction(nextAction);
    setError('');
    try {
      const next = await request(nextAction, {body: nextAction === 'az-path' ? {azPath: path} : recovery});
      update(next.connected && (nextAction === 'connect' || nextAction === 'check-terminal-login')
        ? await request('refresh') : next, recovery !== undefined);
    } catch (error) {
      // Do not continue to show an old connection after a failed change.
      setStatus(undefined);
      setError(error instanceof PanelRequestError ? error.message
        : 'Could not update Azure Account. Check the connection and try again.');
    } finally {
      setAction(undefined);
    }
  }

  const busy = action !== undefined;
  const signingIn = status?.signingIn === true;
  const blocked = busy || signingIn;
  const writable = status?.writable === true;
  const dirty = status !== undefined && path !== status.azPath;
  const connectable = status && ['ready', 'signed-out', 'unsupported-account', 'cli-error'].includes(status.cli);
  const tenants = new Map(status?.inventory?.map(tenant => [tenant.tenantId, tenant.subscriptions]));
  const recoveryByTenant = new Map(status?.tenantRecovery?.map(tenant => [tenant.tenantId, tenant]));
  for (const tenantId of recoveryByTenant.keys()) if (!tenants.has(tenantId)) tenants.set(tenantId, []);
  const sessionId = status?.connectionId;

  function recover(nextAction: RecoveryAction, tenantId: string) {
    if (sessionId && !blocked && !recovering && writable && !dirty) void run(nextAction, {sessionId, tenantId});
  }

  return h('section', {style: {padding: '1.25rem', maxWidth: '44rem'}, 'aria-busy': busy && !signingIn},
    h('h1', null, label),
    h('p', {role: 'status'}, signingIn ? 'Waiting for sign-in on the Harness host…'
      : status?.connected ? 'Azure account connected.'
      : status ? 'Azure account not connected.' : busy ? 'Checking Azure Account…' : 'Azure Account status is unavailable.'),
    error && h('p', {role: 'alert'}, error),
    status && !writable && h('p', {role: 'alert'}, settingsUnavailable),
    !signingIn && status?.loginProblem && h('p', {role: 'status'}, loginGuidance[status.loginProblem]),
    !signingIn && status && !(status.loginProblem && status.cli === 'signed-out') && guidance[status.cli] && h('p', null, guidance[status.cli]),
    !signingIn && status?.terminalCommand && h('div', null,
      h('p', null, 'Run this command in a terminal on the Harness host. After signing in, return here to verify the connection.'),
      h('pre', {style: {whiteSpace: 'pre-wrap', overflowWrap: 'anywhere'}}, h('code', null, status.terminalCommand)),
      h('button', {type: 'button', disabled: blocked || !writable || dirty, onClick: () => void run('check-terminal-login')}, 'Verify terminal sign-in'),
    ),
    status?.executable && h('p', null, 'Selected CLI: ', h('code', null, status.executable.path), ` (${status.executable.version})`),
    h('form', {onSubmit: (event: FormEvent<HTMLFormElement>) => { event.preventDefault(); if (!blocked && writable && dirty) void run('az-path'); }},
      h('label', null, 'Azure CLI executable path ', h('input', {
        value: path,
        onChange: event => setPath(event.currentTarget.value),
        maxLength: 4096,
        disabled: blocked || !writable,
        placeholder: 'Search PATH when blank',
      })),
      ' ', h('button', {type: 'submit', disabled: blocked || !writable || !dirty}, 'Save path'),
    ),
    h('p', null, 'Use only an Azure CLI executable you trust to run on the Harness host. Changing the path ends the existing connection.'),
    h('div', null,
      h('button', {type: 'button', disabled: blocked || !writable || dirty || !connectable || status?.connected, onClick: () => void run('connect')}, 'Connect'),
      signingIn ? h('button', {type: 'button', disabled: busy, onClick: () => void run('cancel-login')}, 'Cancel sign-in')
        : status?.cli === 'signed-out' && h('button', {type: 'button', disabled: blocked || !writable || dirty, onClick: () => void run('login')}, 'Sign in'),
      ' ', h('button', {type: 'button', disabled: blocked || !writable || !status?.wantsConnection, onClick: () => void run('disconnect')}, 'Disconnect'),
      ' ', h('button', {type: 'button', disabled: busy, onClick: () => void run('refresh')}, 'Refresh'),
    ),
    h('p', null, 'Disconnect ends the connection for every Consumer. It does not sign you out of Azure CLI or change your default subscription.'),
    !busy && status?.inventoryUnavailable && h('p', {role: 'alert'},
      'Could not read subscriptions. Check az account list --all on the Harness host, then choose Refresh.'),
    !busy && (status?.inventory || tenants.size > 0) && h('section', {'aria-label': 'Tenant inventory'},
      h('h2', null, 'Tenant inventory'),
      tenants.size === 0 ? h('p', null, 'No enabled Azure public-cloud subscriptions found.')
        : h('ul', null, Array.from(tenants, ([tenantId, subscriptions]) => {
          const tenant = recoveryByTenant.get(tenantId);
          const disabled = blocked || recovering || !writable || dirty;
          return h('li', {key: tenantId},
            h('code', null, tenantId),
            tenant && h('div', null,
              h('p', {role: 'status'}, tenant.running ? 'Checking tenant sign-in on the Harness host…' : 'Tenant needs reauthentication.'),
              tenant.problem && h('p', null, loginGuidance[tenant.problem]),
              !tenant.running && h('button', {type: 'button', disabled, onClick: () => recover('recover-tenant', tenantId)}, 'Reauthenticate tenant'),
              tenant.terminalCommand && h('div', null,
                h('p', null, 'Run this command on the Harness host, then verify tenant sign-in here.'),
                h('pre', {style: {whiteSpace: 'pre-wrap', overflowWrap: 'anywhere'}}, h('code', null, tenant.terminalCommand)),
                h('button', {type: 'button', disabled, onClick: () => recover('check-terminal-recovery', tenantId)}, 'Verify terminal recovery'),
              ),
            ),
            subscriptions.length > 0 && h('ul', null, subscriptions.map(subscription => h('li', {key: subscription.subscriptionId},
              subscription.subscriptionName && h('span', null, subscription.subscriptionName),
              subscription.subscriptionName && ' ',
              h('code', null, subscription.subscriptionId),
            ))),
          );
        })),
    ),
  );
}

export function apply(ctx: ClientContext): void {
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register(
    {name: 'sidebar.panellist', id: AZURE_AUTH_PANEL, label: () => label},
    () => null,
  ));
  ctx.slots.inject('main', () => ctx.slots.register(
    {name: 'main', key: AZURE_AUTH_PANEL},
    AccountPanel,
  ));
}
