import {appendFileSync} from 'node:fs';
import type {Context} from '@deepseek-ai/cordis';
import {
  AZURE_AUTH_CONTRACT_VERSION,
  AZURE_AUTH_SERVICE,
  type AzureAuthService,
  type AzureSession,
} from 'dsh-azure-auth/contract';

export function apply(ctx: Context): void {
  ctx.inject([AZURE_AUTH_SERVICE], (scope) => {
    const service: AzureAuthService = scope.azureAuth;
    const version = service.contractVersion;
    if (version !== AZURE_AUTH_CONTRACT_VERSION) {
      record({event: 'release-consumer', version, state: 'incompatible'});
      return;
    }
    scope.on('azure-auth/connection-changed', (session) => {
      const current: AzureSession | undefined = session;
      record({event: 'connection-changed', sessionId: current?.id});
    });
    scope.on('azure-auth/tenant-recovered', (sessionId, tenantId) => {
      record({event: 'tenant-recovered', sessionId: sessionId.toUpperCase(), tenantId: tenantId.toUpperCase()});
    });
    record({event: 'release-consumer', version, state: service.current() ? 'connected' : 'disconnected'});
  });
}

function record(entry: object): void {
  const log = process.env.AZURE_AUTH_SPIKE_LOG;
  if (log) appendFileSync(log, JSON.stringify(entry) + '\n');
  else console.log('[azure-auth release fixture]', entry);
}
