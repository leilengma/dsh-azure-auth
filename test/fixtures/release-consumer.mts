import {appendFileSync} from 'node:fs';
import type {Context} from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/cordis-plugin-loader';
import {
  AZURE_AUTH_CONTRACT_VERSION,
  AZURE_AUTH_SERVICE,
  type AzureAuthService,
  type AzureSession,
} from 'dsh-azure-auth/contract';

export function apply(ctx: Context): void {
  const consumer = ctx.fiber.entry?.options.id;
  ctx.inject([AZURE_AUTH_SERVICE], (scope) => {
    const service: AzureAuthService = scope.azureAuth;
    const version = service.contractVersion;
    if (version !== AZURE_AUTH_CONTRACT_VERSION) {
      record({event: 'release-consumer', consumer, version, state: 'incompatible'});
      return;
    }
    function observe(session: AzureSession | undefined) {
      if (!session) return;
      session.signal.addEventListener('abort', () => {
        record({event: 'session-ended', consumer, sessionId: session.id, currentId: service.current()?.id});
      }, {once: true});
    }
    scope.on('azure-auth/connection-changed', (session) => {
      observe(session);
      record({event: 'connection-changed', consumer, sessionId: session?.id, currentMatches: service.current() === session,
        fields: session && Object.keys(session).sort()});
      if (consumer === process.env.AZURE_AUTH_FAILING_CONSUMER) throw new Error('test Consumer listener failed');
    }, {prepend: consumer === process.env.AZURE_AUTH_FAILING_CONSUMER});
    scope.on('azure-auth/tenant-recovered', (sessionId, tenantId) => {
      record({event: 'tenant-recovered', sessionId: sessionId.toUpperCase(), tenantId: tenantId.toUpperCase()});
    });
    const initial = service.current();
    observe(initial);
    record({event: 'release-consumer', consumer, version, state: initial ? 'connected' : 'disconnected', sessionId: initial?.id});
  });
}

function record(entry: object): void {
  const log = process.env.AZURE_AUTH_SPIKE_LOG;
  if (log) appendFileSync(log, JSON.stringify(entry) + '\n');
  else console.log('[azure-auth release fixture]', entry);
}
