import type {Context, Volatile} from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/cordis-plugin-loader';
import type {ConnectionFetchRoute} from '@deepseek-ai/dsh-client-connection';
import type {} from '@deepseek-ai/dsh-settings';
import z from '@deepseek-ai/schemastery';
import {ChangeSuperseded, createAccount, SettingsUnavailable, TenantRecoveryUnavailable, type AccountSettings, type RecoveryMode} from './account.js';
import {normalizeGuid, validPathSetting} from './cli.js';
import {AZURE_AUTH_SERVICE} from './contract.js';
import {accountApi, accountMethods, type AccountAction, type AccountStatus} from './panel-state.js';

export const name = 'azure-auth';

interface LiveConfig {
  azPath: Volatile<string>;
  connection: Volatile<AccountSettings['connection']>;
}

export const Config = z.object({
  azPath: z.string().default('').volatile(),
  connection: z.union(['first-use', 'enabled', 'disconnected']).default('first-use').volatile(),
}) as unknown as z<LiveConfig>;

class InvalidRequest extends Error {}

function route(action: AccountAction, handle: (request: Request) => Promise<AccountStatus>): ConnectionFetchRoute {
  return {
    path: `${accountApi}/${action}`,
    methods: [accountMethods[action]],
    requestBody: 'buffered',
    async fetch(request) {
      const headers = {'cache-control': 'no-store'};
      try {
        return Response.json(await handle(request), {headers});
      } catch (error) {
        const [status, code] = error instanceof InvalidRequest ? [400, 'invalid-request'] as const
          : error instanceof ChangeSuperseded ? [409, 'change-superseded'] as const
          : error instanceof TenantRecoveryUnavailable ? [409, 'tenant-recovery-unavailable'] as const
          : error instanceof SettingsUnavailable ? [503, 'settings-unavailable'] as const
          : [500, 'request-failed'] as const;
        return Response.json({error: code}, {status, headers});
      }
    },
  };
}

export function apply(ctx: Context, config: LiveConfig): void {
  const entry = ctx.fiber.entry?.options.id;
  const account = createAccount({
    read: () => ({azPath: config.azPath.get() ?? '', connection: config.connection.get() ?? 'first-use'}),
    writable: () => entry !== undefined && ctx.get('settings')?.writable === true,
    async save(patch) {
      const settings = ctx.get('settings');
      if (!settings?.writable || entry === undefined) throw new SettingsUnavailable();
      try {
        await settings.update(entry, patch);
      } catch {
        throw new SettingsUnavailable();
      }
    },
    changed: session => {
      // All listeners are invoked, even if one throws. Do not let a Consumer block unload.
      void ctx.parallel('azure-auth/connection-changed', session).catch(() => {
        console.warn('Azure Account: a Consumer failed to handle the connection change.');
      });
    },
    recovered: (sessionId, tenantId) => {
      void ctx.parallel('azure-auth/tenant-recovered', sessionId, tenantId).catch(() => {
        console.warn('Azure Account: a Consumer failed to handle tenant recovery.');
      });
    },
  });

  async function recover(request: Request, mode: RecoveryMode) {
    const body: unknown = await request.json().catch(() => undefined);
    if (!body || typeof body !== 'object' || !('tenantId' in body) || !('sessionId' in body)) throw new InvalidRequest();
    const tenantId = normalizeGuid(body.tenantId);
    const sessionId = normalizeGuid(body.sessionId);
    if (!tenantId || !sessionId) throw new InvalidRequest();
    return account.recoverTenant(sessionId, tenantId, mode);
  }

  ctx.effect(() => {
    account.recheck();
    // CLI profiles can be edited by another process without any Harness event.
    const timer = setInterval(account.recheck, 5_000);
    return () => {
      clearInterval(timer);
      account.dispose();
    };
  }, 'azure-auth: Account lifetime');
  ctx.provide(AZURE_AUTH_SERVICE, account.service);
  ctx.on('loader/volatile-update', account.recheck);
  // Cordis waits for dependent fibers before disposing our ordinary effects.
  // Abort before notifying them, so even their teardown can await session work.
  ctx.on('internal/status', fiber => {
    if (fiber === ctx.fiber && !ctx.get(AZURE_AUTH_SERVICE)) account.dispose();
  });

  ctx.inject(['settings'], scope => {
    scope.effect(() => scope.settings.configure({auto: false}, ctx.fiber), 'azure-auth: custom Account panel');
  });
  ctx.inject(['connection'], scope => {
    scope.effect(() => {
      const routes = [
        route('status', account.status),
        route('refresh', request => account.refresh(request.signal)),
        route('connect', () => account.change({kind: 'connect'})),
        route('login', account.startLogin),
        route('cancel-login', account.cancelLogin),
        route('check-terminal-login', () => account.change({kind: 'check-terminal-login'})),
        route('disconnect', () => account.change({kind: 'disconnect'})),
        route('recover-tenant', request => recover(request, 'browser')),
        route('check-terminal-recovery', request => recover(request, 'terminal')),
        route('az-path', async request => {
          const body: unknown = await request.json().catch(() => undefined);
          if (!body || typeof body !== 'object' || !('azPath' in body) || !validPathSetting(body.azPath)) {
            throw new InvalidRequest();
          }
          return account.change({kind: 'path', azPath: body.azPath});
        }),
      ];
      const unregister = routes.map(route => scope.connection.fetch.register(route));
      return async () => {
        for (const dispose of unregister.reverse()) await dispose();
      };
    }, 'azure-auth: authenticated routes');
  });
}
