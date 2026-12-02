# Azure Auth contract (v1)

**Status:** v1 TypeScript surface, CLI connection lifecycle, primary sign-in, tenant inventory, shared tokens, and tenant recovery are available in the local release candidate · **Owner:** `dsh-azure-auth` · **First Consumer:** `dsh-foundry-bridge`
**Decisions:** [ADR-0001](adr/0001-shared-azure-connection-plugin.md) · **Terms:** [GLOSSARY](../GLOSSARY.md)

This document defines how a **Consumer** plugin gets Azure credentials from `dsh-azure-auth`. It is the only interface between the plugins. Anything not written here is internal to `dsh-azure-auth` and can change without notice.

## 1. Roles

| | `dsh-azure-auth` (provider) | Consumer (for example `dsh-foundry-bridge`) |
|---|---|---|
| Owns | The Azure connection, the Azure CLI path, sign-in, Disconnect, tenant reauthentication, isolated tenant CLI profiles, token cache | Its own domain data (for example the Foundry catalog and model preferences) |
| UI | **Azure Account** page: CLI path, Connect, Sign in with Azure, terminal fallback, Disconnect, tenant list with reauthentication, Refresh | No sign-in UI. Shows the connection state and links to Azure Account |
| Persists | `azPath`, `connection` | Nothing about Azure credentials |
| Runs `az` | Yes, the only plugin that does | Never |

There is exactly **one Azure connection per Harness profile**. Disconnecting in Azure Account ends it for every Consumer.

## 2. How the plugins communicate

Both plugins run in the same Harness host process, inside one Cordis app. They communicate in two ways, both in-process. There is no HTTP between them, and tokens never reach a browser.

1. **Service (request/response):** `dsh-azure-auth` registers the Cordis service `azureAuth` (`ctx.provide`). A Consumer reaches it with `ctx.inject(['azureAuth'], …)`.
2. **Events (push):** `dsh-azure-auth` emits Cordis events with `ctx.emit`. A Consumer listens with `ctx.on`, which Cordis removes when the Consumer unloads.

```text
 Browser                       Harness host process (one Cordis app)
 ───────                       ───────────────────────────────────────────────────────────
 Azure Account page ──/api/azure-auth/*──▶ dsh-azure-auth ──spawns──▶ az (selected path)
                                             │   ▲
                         ctx.provide         │   │ getToken / inventory / invalidateToken
                         ('azureAuth')       ▼   │
                                       Cordis service registry
                                             │   │
                         ctx.emit(           │   │ ctx.inject(['azureAuth'])
                         'azure-auth/…')     ▼   │
 Foundry page ──/api/foundry-bridge/*──▶ dsh-foundry-bridge ──Bearer──▶ ARM / Foundry
```

The browser pages talk only to their own plugin's authenticated `/api` routes. A Consumer page opens Azure Account with the shared client layout: `ctx.layout.selectPanel('azure-auth')`.

### Lifecycle

- **Install:** add `dsh-azure-auth` and each Consumer as direct dependencies of the same Harness profile. Only `dsh-azure-auth`'s bundle patch inserts the fixed entry below. A Consumer lists a compatible `dsh-azure-auth` version in its npm `dependencies` for the shared contract, but its bundle patch inserts only the Consumer's own entry. Do not copy the provider entry into a Consumer patch or add it manually: Harness `0.2.2-rc.5` retains repeated inserts in the composed profile and refuses settings writes to that ID, even when only one service and panel are live. See the [packed installation results](installation-spike.md).

  ```yaml
  - insert:
      - id: azure-auth        # fixed; inserted only by dsh-azure-auth
        name: dsh-azure-auth
  ```

- **Startup order does not matter.** A fiber that injects `azureAuth` waits until the service exists. The Consumer's own page and routes must not inject it, so they stay available and can explain a missing service (§6).
- **Unload or reload of `dsh-azure-auth`:** Cordis removes the service and disposes every Consumer fiber that injected it. Before that, the current session's `signal` aborts. Consumers must not keep `AzureSession` references outside an injecting fiber.
- **Connection changes:** these end the current session, abort its `signal`, and emit `azure-auth/connection-changed`:
  - Connect, sign-in, Disconnect or a CLI path change
  - The CLI's signed-in account changing
  - Plugin unload

  A Consumer drops everything it derived from the old session.

## 3. TypeScript surface

`dsh-azure-auth` exports the contract types from the subpath `dsh-azure-auth/contract`. That module contains types, constants and a structural error guard: no `az`, no Node built-ins. A Consumer lists `dsh-azure-auth` in `dependencies` for this contract and imports only this subpath. That dependency does not replace the direct profile installation.

```ts
export const AZURE_AUTH_SERVICE = 'azureAuth';
export const AZURE_AUTH_PLUGIN_ID = 'azure-auth';
export const AZURE_AUTH_PANEL = 'azure-auth';
export const AZURE_AUTH_CONTRACT_VERSION = 1;

/** Fixed token audiences. Only a dsh-azure-auth release adds one. */
export type AzureResource =
  | 'arm'                  // https://management.azure.com/
  | 'cognitive-services';  // https://cognitiveservices.azure.com

export interface AzureAuthService {
  /** Major contract version. A Consumer refuses an unknown value (§6). */
  readonly contractVersion: number;
  /** The live session, or undefined when the Azure connection is not usable. */
  current(): AzureSession | undefined;
}

export interface AzureSession {
  /** Opaque and unique per session. Never derived reversibly from account data. */
  readonly id: string;
  /** Aborts when this session ends. It never un-aborts; a later connection is a new session. */
  readonly signal: AbortSignal;
  /** Enabled Azure public-cloud subscriptions known to the CLI, grouped by tenant. Always read fresh. */
  inventory(signal: AbortSignal): Promise<readonly AzureTenant[]>;
  /** Tenant-scoped Entra access token for one fixed Resource. */
  getToken(tenantId: string, resource: AzureResource, signal: AbortSignal): Promise<AzureToken>;
  /** Drop a cached token that the Resource rejected (for example HTTP 401). No-op for an unknown token. */
  invalidateToken(token: AzureToken): void;
}

export interface AzureTenant {
  readonly tenantId: string; // lower-case GUID
  readonly subscriptions: readonly AzureSubscription[];
}
export interface AzureSubscription {
  readonly subscriptionId: string; // lower-case GUID
  readonly subscriptionName?: string;
}

export interface AzureToken {
  readonly value: string;     // host memory only; never log, persist or send to a browser
  readonly expiresAt: number; // epoch ms
  readonly tenantId: string;
  readonly resource: AzureResource;
}

export type AzureAuthErrorCode =
  | 'session-ended'        // this session ended before or during the call
  | 'signed-out'           // the CLI has no usable sign-in
  | 'reauth-required'      // the tenant needs interactive sign-in (MFA, CA policy, expired refresh)
  | 'no-access-in-tenant'  // the account is not a member of the tenant
  | 'invalid-request'      // malformed tenantId or unknown Resource
  | 'cli-error';           // any other sanitized CLI failure

export interface AzureAuthError extends Error {
  readonly name: 'AzureAuthError';
  readonly code: AzureAuthErrorCode;
  readonly tenantId?: string;
}
/** Structural check. Never use instanceof across plugins. */
export function isAzureAuthError(error: unknown): error is AzureAuthError;

declare module '@deepseek-ai/cordis' {
  interface Context {
    azureAuth: AzureAuthService;
  }
  interface Events {
    /** The current session changed. `session` is the new one, or undefined when none is usable. */
    'azure-auth/connection-changed'(session: AzureSession | undefined): void;
    /** A tenant reauthentication succeeded in Azure Account. Retry work for that tenant. */
    'azure-auth/tenant-recovered'(sessionId: string, tenantId: string): void;
  }
}
```

## 4. Behaviour guarantees (provider side)

### Sessions

- `current()` is synchronous and returns a session only when the connection is enabled and the CLI's account was verified. It returns `undefined` on first use, after Disconnect, while signed out, during sign-in, and before the first verification after startup.
- A session belongs to one CLI path and one verified CLI account. `id` changes when either changes. This release identifies the account by the normalized username reported by the Azure public-cloud CLI. The CLI subscription cache does not expose a stable Entra principal ID, so a replacement account with the same username cannot be distinguished. The selected subscription and its home tenant do not identify the user.
- When the provider notices that the CLI now has a different signed-in account, it ends the old session and, if the new account is signed in, opens a new one. It then emits `connection-changed` once.

### Tokens

- `getToken` checks the session's account before it returns a token. The check is cheap and shared between concurrent callers.
- Tokens are cached per `(session, tenant, resource)` and reused while they are valid for more than 5 minutes. Concurrent matching callers share one acquisition. Tenant GUIDs are case-insensitive and normalized to lower case. `invalidateToken` only drops the exact cached `AzureToken` object, so a late 401 cannot discard a replacement.
- After acquiring a token, the provider checks the primary CLI account again and discards the token if verification fails or the account has changed. Azure CLI does not expose a principal selector with `get-access-token --tenant`; verification cannot detect an external switch away and back between the two checks. As with other Azure CLI integrations, don't switch accounts in the shared CLI profile during active requests.
- Once `session.signal` aborts, the cache is cleared and session calls reject with `session-ended`; pending calls can instead receive `signed-out` when the isolated profile used a different principal. Ending a local session does not revoke a bearer token already issued by Entra; Consumers must stop using it and abort work tied to that session.
- A caller's own `signal` aborting rejects with `signal.reason`, not with an `AzureAuthError`. That abort does not cancel a shared acquisition other callers still wait for.

Tenant recovery:

- If the tenant was reauthenticated in Azure Account, the provider uses that tenant's isolated CLI profile, but only for the same principal. A different principal ends the connection (`signed-out` to callers, Disconnect with `identity-changed` in Azure Account).
- `reauth-required` from any Consumer marks the tenant as needing reauthentication in Azure Account. A later successful acquisition for that tenant clears the mark. Refresh Azure Account to see outstanding recovery actions, including for tenants with no listed subscription.
- Recovery uses browser sign-in on the Harness host or verifies terminal sign-in in the profile created for that attempt. Disconnect ends the attempt without publishing it, and clears all tenant marks and isolated profiles.

### Inventory

- Each call runs `az account list --all` and verifies the session account before and after. Only `Enabled` subscriptions in `AzureCloud` for the verified CLI user are returned. Tenant and subscription IDs are lower-case GUIDs.
- If the connection ends during the read, the call rejects with `session-ended`; it never returns the old inventory. A caller can cancel its own read without ending the session.
- Azure Account **Refresh** rechecks the account and reads the CLI's current inventory. It does not start sign-in, force an Azure-side subscription sync, or change the CLI's default subscription. The provider never calls `az logout`.

### Events

- `connection-changed` fires after `current()` already returns the new value. It fires at most once per transition and never for the same session twice.
- `tenant-recovered` fires only for the current session, after the recovered tenant profile is ready for `getToken`.

## 5. Consumer obligations

- Never spawn `az`, read Azure CLI files, or persist, log or return tokens to a browser.
- Bind every piece of work to one session: combine `session.signal` with the work's own signal, and drop results whose `session.id` is no longer current.
- On `connection-changed`, invalidate all state derived from the old session. Start again only if `session` is defined.
- On `tenant-recovered`, retry affected work only if the event's session ID is still current.
- On HTTP 401 from a Resource, call `invalidateToken(token)` and retry at most once.
- Map `AzureAuthError.code` to your own user-facing errors. For `reauth-required`, `no-access-in-tenant` and `signed-out`, point the user to **Azure Account** and do not invent your own sign-in flow.
- Depend on a compatible `dsh-azure-auth` version range, document the direct profile installation, and leave the provider entry to its own bundle (§2).

## 6. Compatibility

- `contractVersion` changes only for a breaking change. Adding an `AzureResource` value, an error code, or an optional field is a minor change. `isAzureAuthError` recognizes only codes known to the Consumer's installed contract. Use a sanitized `cli-error` fallback for an unrecognized provider failure, while preserving caller cancellation.
- A Consumer checks `ctx.azureAuth.contractVersion === 1` inside its inject callback. On any other value it registers nothing that needs Azure and reports "incompatible Azure Auth plugin" in its own page.
- A Consumer reports three states without injecting the service: `ctx.get('azureAuth')` is absent ("Azure Auth plugin not loaded"), the version is incompatible, or `current()` is `undefined` ("Azure account not connected"). Its page always offers **Refresh** to recheck availability. Offer **Open Azure Account** when the panel exists, otherwise explain how to install or enable it. When connected, Refresh must request fresh Consumer data, not merely repaint the cached view.

## 7. Out of scope for v1

- Account details for Consumers (user name, principal, default subscription). Consumers get only `session.id`.
- Audiences outside `AzureResource`, other clouds, managed identity, service principals, keys.
- A Consumer-initiated connect or sign-in.
- Remote (browser) access to the service.
