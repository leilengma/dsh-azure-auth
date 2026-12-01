---
status: accepted
supersedes: "dsh-foundry-bridge#11 (keep Azure auth inside the bridge until a second consumer exists)"
---

# One Azure connection per profile, owned by a separate plugin

Azure CLI sign-in, the CLI path, Disconnect, tenant reauthentication and token caching move out of `dsh-foundry-bridge` into the `dsh-azure-auth` plugin. That plugin owns the profile's single Azure connection and its **Azure Account** page. Consumers get tokens only through the in-process Cordis service `azureAuth`, limited to a fixed set of Resources, and never run `az` themselves. We split now, before a second Consumer exists, so the bridge can be limited to model configuration. To reduce the risk of getting the contract wrong, it covers only what the bridge uses today and is versioned (`contractVersion`).

## Considered options

- **npm library bundled by each Consumer:** rejected. Every plugin would get its own connection, sign-in UI and token cache, and Disconnect would mean different things in different places.
- **Each Consumer keeps its own "connected" intent over a shared CLI:** rejected because connection logic would come back in every plugin.
- **Accept any token audience:** rejected. It does not protect against malicious code, since any host plugin could run `az` itself. A fixed enum keeps accidental scope growth visible in review.

## Consequences

- Install the provider and each Consumer as direct dependencies of the same Harness profile. Only the provider's bundle patch inserts `azure-auth`. A Consumer can resolve and load the provider transitively by inserting it, but Harness `0.2.2-rc.5` does not deduplicate the composed entries. Even when only one service and panel run, duplicate entries prevent settings writes. The [packed installation spike](../installation-spike.md) verified that explicit installation keeps one writable provider entry in either install order.
- Errors cross the plugin boundary as `code` values, not classes, because each plugin may load its own copy of a class.
- Settings from `dsh-foundry-bridge` 0.1.0 (`azPath`, `connection`) are not migrated. It was never published.
