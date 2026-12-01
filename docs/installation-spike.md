# Packed Harness installation spike (#1)

**Decision:** Install Azure Account and each Consumer as direct dependencies of the same Harness profile. Only the provider bundle inserts `azure-auth`. A Consumer can load the provider transitively by inserting it, but a second insert breaks settings writes even though the UI and service still look healthy.

## Reproduce

Tested on macOS arm64 with the Harness desktop `dsh` launcher **0.2.2-rc.5** (bundled pnpm **11.28.5**), Node **22.23.0**, npm **10.9.8**, Playwright Core **1.65.1**, and Chrome **158.0.8127.38**. All three fixture packages are **0.0.0**; the provider uses Schemastery **3.19.0**. No real Azure CLI, account, tokens, or cloud requests are involved.

```sh
npm ci --registry=https://registry.npmjs.org
npm test
```

Set `DSH_BIN` or `CHROMIUM_BIN` to override the launcher or browser executable. The [test](../test/installation.test.mjs) generates fixtures in a temporary directory, packs each with `npm pack --ignore-scripts --silent`, and creates a separate `DSH_HOME` for each matrix row. The Consumers depend on the provider tarball via `file:/absolute/...tgz`, not a workspace link. Each provider install and each Consumer install is a separate command so install order is observable:

```sh
dsh plugin --profile web add /absolute/path/to/fixture.tgz -w  # repeat in matrix order
dsh web --dump-config
dsh web --no-open --host 127.0.0.1 --port 0
dsh plugin --profile web remove dsh-azure-auth-spike-a -w     # while Harness is stopped
```

Playwright opens each actual Harness panel through the sidebar and follows the Consumer shortcut to Azure Account. Each Consumer's Cordis injection performs synthetic work through `azureAuth`; the provider records its instance ID, which Consumer called it, and the live value of a non-secret setting. A seed boot requests a real Harness `settings.update`, and later boots run without the seed. Hot unload appends `- id: azure-auth` with `disabled: true` to the profile's `cordis.patch.yml`; hot reload removes that override without restarting Harness. The test verifies both injected fibers are disposed and produce no work while unloaded, both Consumer panels remain openable, and both Consumers resume work through a fresh provider instance when it returns.

## Results

`P` is `dsh-azure-auth` (`azure-auth`); `A` and `B` are `dsh-azure-auth-spike-a` and `dsh-azure-auth-spike-b` (`consumer-a` and `consumer-b`). The table shows only fixture entries from `dsh web --dump-config`; each listed package is a direct dependency at the end of that row, in the order it was added. **Auto** Consumers insert `P` and themselves; **explicit** Consumers insert only themselves but keep the npm dependency on `P`.

| Direct install order | Composed entries in order | Observed outcome |
| --- | --- | --- |
| Auto A | P, A | **Activation passed:** A called the injected service; Azure Account opened directly and from A. |
| Auto A → auto B | P, A, P, B | **Deduplication failed:** both called one running provider, and only one panel appeared, but saving settings failed. |
| P → auto B → auto A | P, P, B, P, A | **Deduplication failed:** same runtime and settings failure with P installed first. |
| Auto A → auto B → P | P, A, P, B, P | **Deduplication failed:** same runtime and settings failure with P installed last. |
| P → explicit A → explicit B | P, A, B | **Passed:** P alone opens its panel; adding A then B keeps one provider and the saved value. |
| Explicit A → P → explicit B | A, P, B | **Passed:** A alone shows its own panel without Azure service or panel. Adding P enables A; adding B shares that same service. |
| Remove A in each explicit profile | P, B | **Passed:** B still performs work through the single provider; its connector and the Azure Account panel remain usable and the saved value survives. |

Every duplicate-entry case rejected the settings update with `Configuration for "azure-auth" is overridden by a home patch or command-line overlay`; the value was not written. Both explicit profiles passed hot unload/reload and a process restart with the saved value intact. The browser test waited for the Azure Account sidebar entry to return before using the Consumer shortcut again. The suite asserts the observed duplicate-entry behavior as well as the working fallback; if a newer Harness changes deduplication, rerun and revisit the installation decision rather than assuming it changed safely.
