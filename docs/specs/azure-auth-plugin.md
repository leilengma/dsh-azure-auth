# Build the Azure Account plugin

**Status:** T0 and T1 complete; the release candidate can connect an existing CLI account ([#3](https://github.com/leilengma/dsh-azure-auth/issues/3)) and sign in from Azure Account ([#4](https://github.com/leilengma/dsh-azure-auth/issues/4)). Azure Account and Consumers can refresh tenant inventory ([#5](https://github.com/leilengma/dsh-azure-auth/issues/5)). Host Consumers can share tenant-scoped tokens ([#6](https://github.com/leilengma/dsh-azure-auth/issues/6)) and retry after Azure Account recovers a tenant ([#7](https://github.com/leilengma/dsh-azure-auth/issues/7)). **Normative interface:** [Azure Auth v1](../contract.md). **Decision:** [one connection per profile](../adr/0001-shared-azure-connection-plugin.md).

**Outcome:** A user installs Azure Account and a Consumer into the same Harness profile, opens **Azure Account** in Harness settings, connects once, and can use that connection from any compatible Consumer. The provider works without Foundry installed. It does not discover models or call Foundry. There is no migration of unpublished bridge credentials or settings.

## Implementation order and acceptance criteria

### T0: Spike installation and loading

[Results and reproduction](../installation-spike.md): a packed Consumer using the proposed fixed-id insert can load the service and panel on its own. Additional inserts duplicate the `azure-auth` profile entry and prevent saving settings. Explicit provider and Consumer installation passed in both orders, including persistence across restart and Consumer removal, and hot unload/reload of the service. Only the provider bundle may insert `azure-auth`.

### T1: Publishable skeleton and contract

The [local release candidate](../../README.md#build-and-install-the-local-release-candidate) packs the host, browser client, single-entry bundle patch and `./contract` export. The standalone Consumer fixture compiles against the **packed** artifact and detects the v1 service with no current session in an installed Harness. The contract test asserts that its export loads with no runtime imports and recognizes cross-realm errors structurally. Use local packed artifacts for integration until a distributable dependency reference exists; record the chosen registry release or immutable, installable Git reference before releasing the bridge.

### T2: Move the account lifecycle behind the service

Port `src/host/azure-auth/{cli,account}.ts` and their fake-CLI tests from the bridge. Preserve executable validation, cancellation, terminal sign-in fallback, empty-profile guard and isolated tenant login. Bind settings and isolated profiles to the auth plugin, not the bridge. Persist `azPath` and connection intent, never token values. No fallback from an invalid explicit CLI path, no change to the user's default subscription, and no `az logout` on Disconnect.

Implement fresh tenant inventory and session transitions as specified in the contract. Test startup with a saved connection, sign-out, CLI path change, external primary-account switch, Disconnect during an outstanding call and disposal/reload. Assert old work cannot publish inventory or tokens; the new session exposes no principal or default subscription to Consumers.

### T3: Shared tokens, tenant recovery and events

Generalize the bridge's `src/host/azure-auth/inference.ts` credential logic for the two allowed Resources. Test that the cache and concurrent acquisition are shared only for the same session, tenant and Resource; aborting one caller does not cancel another. Rejection of an older token must not evict its replacement. Check identity before returning cached credentials and after acquisition. Never use an isolated tenant profile for a different principal.

Keep the set of tenants requiring reauthentication in the provider, scoped to the current session. A Consumer token error marks a tenant without a callback into the bridge. Reject invalid or ineligible reauth requests on the host. On successful interactive recovery, replace the tenant's credential state before emitting `tenant-recovered`; clear old marks when a session ends. Test with two Consumers and with a recovery finishing after Disconnect. Events for an ended session must not resurrect it.

### T4: Azure Account settings and host routes

Move the Account controls into the plugin's **Azure Account** panel (`azure-auth`). Move status, CLI path, Connect, login/cancel, terminal verification, tenant reauthentication and Disconnect handlers to authenticated `connection.fetch` routes under `/api/azure-auth`. The page shows tenant state and offers Refresh to recheck account and inventory; Refresh does not sign in or change the default subscription. Explain that Disconnect affects every Consumer but leaves Azure CLI signed in. Browser responses and logs must contain no tokens or raw CLI credential output. Test the UI with fake signed-out, connected, reauth-required, settings-unavailable and CLI-unavailable states.

### T5: Handoff to the bridge

Run type checks, fake-CLI tests and an installed Harness smoke test with both plugins. Record results for connect → inventory → token acquisition → tenant recovery → disconnect and hot reload. The bridge cutover can start against the v1 fixture after T1; it is release-ready only once T0–T5 and the bridge's installed smoke test pass.
