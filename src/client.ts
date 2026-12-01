import {createElement as h, useEffect, useState, type ComponentType, type FormEvent} from 'react';
import {AZURE_AUTH_PANEL} from './contract.js';
import {accountApi, accountMethods, type AccountAction, type AccountStatus} from './panel-state.js';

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
  'signed-out': 'Azure CLI is signed out. Sign in on the Harness host with az login, then choose Connect.',
  'unsupported-account': 'Sign in to Azure CLI with a user account in Azure public cloud, then choose Connect.',
  'ready': '',
};

class PanelRequestError extends Error {}

async function request(action: AccountAction, options?: {path?: string; signal?: AbortSignal}): Promise<AccountStatus> {
  const response = await fetch(`${accountApi}/${action}`, {
    method: accountMethods[action],
    signal: options?.signal,
    ...(options?.path !== undefined && {
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({azPath: options.path}),
    }),
  });
  if (!response.ok) {
    throw new PanelRequestError(response.status === 503 ? settingsUnavailable
      : response.status === 400 ? 'Enter an absolute path to the executable, or leave it blank.'
      : response.status === 409 ? 'Another Azure Account change took precedence. Check Azure CLI to see the current connection.'
      : 'Could not reach Azure Account. Check that the plugin is enabled, then try again.');
  }
  return response.json();
}

function AccountPanel() {
  const [status, setStatus] = useState<AccountStatus>();
  const [path, setPath] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(true);

  function update(next: AccountStatus) {
    setStatus(next);
    setPath(next.azPath);
  }

  useEffect(() => {
    const controller = new AbortController();
    void request('status', {signal: controller.signal}).then(next => {
      if (!controller.signal.aborted) update(next);
    }, error => {
      if (!controller.signal.aborted) setError(error instanceof PanelRequestError ? error.message
        : 'Could not load Azure Account. Check that the plugin is enabled, then try again.');
    }).finally(() => {
      if (!controller.signal.aborted) setBusy(false);
    });
    return () => controller.abort();
  }, []);

  async function run(action: AccountAction) {
    setBusy(true);
    setError('');
    try {
      update(await request(action, action === 'az-path' ? {path} : undefined));
    } catch (error) {
      // Do not continue to show an old connection after a failed change.
      setStatus(undefined);
      setError(error instanceof PanelRequestError ? error.message
        : 'Could not update Azure Account. Check the connection and try again.');
    } finally {
      setBusy(false);
    }
  }

  const writable = status?.writable === true;
  const dirty = status !== undefined && path !== status.azPath;
  const connectable = status && ['ready', 'signed-out', 'unsupported-account', 'cli-error'].includes(status.cli);
  return h('section', {style: {padding: '1.25rem', maxWidth: '44rem'}, 'aria-busy': busy},
    h('h1', null, label),
    h('p', {role: 'status'}, status?.connected ? 'Azure account connected.'
      : status ? 'Azure account not connected.' : busy ? 'Checking Azure Account…' : 'Azure Account status is unavailable.'),
    error && h('p', {role: 'alert'}, error),
    status && !writable && h('p', {role: 'alert'}, settingsUnavailable),
    status && guidance[status.cli] && h('p', null, guidance[status.cli]),
    status?.executable && h('p', null, 'Selected CLI: ', h('code', null, status.executable.path), ` (${status.executable.version})`),
    h('form', {onSubmit: (event: FormEvent<HTMLFormElement>) => { event.preventDefault(); if (!busy && writable && dirty) void run('az-path'); }},
      h('label', null, 'Azure CLI executable path ', h('input', {
        value: path,
        onChange: event => setPath(event.currentTarget.value),
        maxLength: 4096,
        disabled: busy || !writable,
        placeholder: 'Search PATH when blank',
      })),
      ' ', h('button', {type: 'submit', disabled: busy || !writable || !dirty}, 'Save path'),
    ),
    h('p', null, 'Use only an Azure CLI executable you trust to run on the Harness host. Changing the path ends the existing connection.'),
    h('div', null,
      h('button', {type: 'button', disabled: busy || !writable || dirty || !connectable || status?.connected, onClick: () => void run('connect')}, 'Connect'),
      ' ', h('button', {type: 'button', disabled: busy || !writable || !status?.wantsConnection, onClick: () => void run('disconnect')}, 'Disconnect'),
      ' ', h('button', {type: 'button', disabled: busy, onClick: () => void run('status')}, 'Check Azure CLI'),
    ),
    h('p', null, 'Disconnect ends the connection for every Consumer. It does not sign you out of Azure CLI or change your default subscription.'),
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
