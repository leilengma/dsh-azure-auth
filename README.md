# dsh-azure-auth
Azure Account settings plugin for DeepSeek Harness. Connect an existing Azure CLI account or sign in from Azure Account, then share one session across Consumers in the same Harness profile. Azure Account and Consumers can read the current session’s tenant inventory. Host Consumers share tenant-scoped tokens for Azure Resource Manager and Cognitive Services without invoking Azure CLI themselves.

- [Plugin communication and TypeScript contract (v1)](docs/contract.md)
- [Implementation plan and acceptance tests](docs/specs/azure-auth-plugin.md)
- [Packed installation spike and reproduction](docs/installation-spike.md)
- [Why a separate plugin?](docs/adr/0001-shared-azure-connection-plugin.md)
- [Glossary](GLOSSARY.md)

## Build and install the local release candidate

With Node 22.18+ and Harness `0.2.2-rc.5`, run from this checkout:

```sh
npm ci --registry=https://registry.npmjs.org
npm pack
# Use a clean test profile; no Foundry plugin is required.
export DSH_HOME="$(mktemp -d)"
dsh plugin --profile web add "$PWD/dsh-azure-auth-0.1.0-rc.1.tgz" -w
dsh web
```

This tarball is a local integration artifact, not a registry release.

## Connect or sign in to Azure CLI

Open **Azure Account**. Leave the path blank to search absolute entries in `PATH` and common locations on the Harness host, or **Save path** with an absolute path to a trusted, directly executable Azure CLI on macOS or Linux. An invalid explicit path never falls back. This setting controls which executable runs on the host: only grant access to this Harness profile to people you trust to choose what runs there.

Click **Connect** to verify the CLI's selected Azure public-cloud user account. If Azure CLI is signed out, click **Sign in** to open a browser on the Harness host. **Cancel sign-in** stops the pending CLI process; it does not sign out an account in Azure CLI. If the host cannot open a browser, run the displayed device-code command in a terminal on that host, then choose **Verify terminal sign-in**. Both sign-in paths check for an empty CLI profile before starting; if the profile already has subscriptions, use **Connect** once Azure CLI has a verifiable account. Avoid running changes to the same Azure CLI profile concurrently.

**Refresh** rechecks the account and, when connected, reads the CLI's current enabled Azure public-cloud subscriptions grouped by tenant. It does not start sign-in or change the default subscription. Only the path and connection intent are saved; on restart the plugin verifies the configured CLI again before exposing a session. Existing bridge settings are not migrated.

**Disconnect** ends the connection for every Consumer but does not sign you out of Azure CLI or change your default subscription. Saving a different path also ends the connection; click **Connect** to use the new path.

## Develop a Consumer against the tarball

In the Consumer checkout, use the actual tarball (not a workspace link) as an npm runtime dependency, and use Cordis's types to build the host plugin:

```sh
npm pkg set 'dependencies.dsh-azure-auth=file:/absolute/path/to/dsh-azure-auth-0.1.0-rc.1.tgz'
npm install -D @deepseek-ai/cordis@4.1.0
```

Keep the `file:` dependency absolute in the Consumer's `package.json` before packing. `npm install /absolute/path/to/the.tgz` alone saves a relative path, which won't resolve from the installed Harness profile.

Import only `dsh-azure-auth/contract`. The [standalone Consumer fixture](test/fixtures/release-consumer.mts) demonstrates typed service injection and event listeners; it is a smoke test, not an example of the [Consumer status UI](docs/contract.md#6-compatibility). Inside an injecting fiber, check `contractVersion` before subscribing to events or using `current()`. The release candidate returns `undefined` from `current()` until a connection is verified. Call `session.inventory(signal)` for a fresh read of that session’s subscriptions or `session.getToken(tenantId, resource, signal)` for a token scoped to one tenant and Resource. Keep tokens in host memory only. If the Resource returns HTTP 401, call `session.invalidateToken(token)` with the returned object and retry at most once. Use `isAzureAuthError` for known structured errors, not `instanceof`. When a Consumer reports `reauth-required`, open or refresh **Azure Account**, then select **Reauthenticate tenant**. If browser sign-in is unavailable, run the displayed command on the Harness host and select **Verify terminal recovery**. Consumers can retry affected work on `azure-auth/tenant-recovered` if the event's session is still current.

For an installed bridge smoke test, add the packed Consumer to the **same profile** as Azure Account (`dsh plugin --profile web add /absolute/path/to/consumer.tgz -w`). The Consumer's npm dependency does not replace the direct profile install. Only the provider's bundle inserts `azure-auth`, and the Consumer's bundle inserts only itself. Keep both local tarballs available during local installation; replace the local dependency reference with a distributable one before releasing the bridge.

Run `npm run test:release` to pack and install the provider with two Consumers and verify the connection lifecycle, including interactive sign-in, cancellation, terminal fallback, the empty-profile guard, inventory refresh, and tenant recovery with both Consumers retrying, against a fake Azure CLI. The test needs `dsh` and Chrome; set `DSH_BIN` or `CHROMIUM_BIN` to override the executables. `npm test` also runs the earlier, synthetic [installation spike](docs/installation-spike.md).
