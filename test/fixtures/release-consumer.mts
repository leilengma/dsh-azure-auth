import {appendFileSync} from 'node:fs';
import type {Context} from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/cordis-plugin-loader';
import type {} from '@deepseek-ai/dsh-client-connection';
import {
  AZURE_AUTH_CONTRACT_VERSION,
  AZURE_AUTH_SERVICE,
  isAzureAuthError,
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
    scope.on('azure-auth/tenant-recovered', async (sessionId, tenantId) => {
      const session = service.current();
      let retrySucceeded = false;
      if (session?.id === sessionId) {
        try {
          await session.getToken(tenantId, 'arm', session.signal);
          retrySucceeded = true;
        } catch { /* Record failure without exposing the CLI output or token. */ }
      }
      record({event: 'tenant-recovered', consumer, sessionId, tenantId, retrySucceeded});
    });
    scope.inject(['connection'], web => {
      web.effect(() => web.connection.fetch.register({
        path: `/api/test-consumer-inventory/${consumer}`,
        methods: ['GET'],
        requestBody: 'buffered',
        async fetch(request) {
          const session = service.current();
          if (!session) return new Response(null, {status: 409});
          return Response.json({sessionId: session.id, inventory: await session.inventory(request.signal)});
        },
      }));
      web.effect(() => web.connection.fetch.register({
        path: `/api/test-consumer-credentials/${consumer}`,
        methods: ['GET'],
        requestBody: 'buffered',
        async fetch(request) {
          const session = service.current();
          if (!session) return new Response(null, {status: 409});
          const params = new URL(request.url).searchParams;
          const resource = params.get('resource') === 'cognitive-services' ? 'cognitive-services' : 'arm';
          try {
            await session.getToken(params.get('tenant') ?? '', resource, request.signal);
            return new Response(null, {status: 204});
          } catch (error) {
            request.signal.throwIfAborted();
            return Response.json({code: isAzureAuthError(error) ? error.code : 'cli-error'}, {status: 502});
          }
        },
      }));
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
