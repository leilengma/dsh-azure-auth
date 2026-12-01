# dsh-azure-auth
Azure Account settings plugin for DeepSeek Harness. The current release candidate is **disconnected only**: it loads the panel and exposes the v1 Auth service, but does not invoke Azure CLI, sign in, or issue tokens.

- [Plugin communication and TypeScript contract (v1)](docs/contract.md)
- [Implementation plan and acceptance tests](docs/specs/azure-auth-plugin.md)
- [Packed installation spike and reproduction](docs/installation-spike.md)
- [Why a separate plugin?](docs/adr/0001-shared-azure-connection-plugin.md)
- [Glossary](GLOSSARY.md)

## Build and install the disconnected release candidate

With Node 22.18+ and Harness `0.2.2-rc.5`, run from this checkout:

```sh
npm ci --registry=https://registry.npmjs.org
npm pack
# Use a clean test profile; no Foundry plugin is required.
export DSH_HOME="$(mktemp -d)"
dsh plugin --profile web add "$PWD/dsh-azure-auth-0.1.0-rc.1.tgz" -w
dsh web
```

Open **Azure Account**. It reports **Azure account not connected**. This tarball is a local integration artifact, not a registry release.

## Develop a Consumer against the tarball

In the Consumer checkout, use the actual tarball (not a workspace link) as an npm runtime dependency, and use Cordis's types to build the host plugin:

```sh
npm pkg set 'dependencies.dsh-azure-auth=file:/absolute/path/to/dsh-azure-auth-0.1.0-rc.1.tgz'
npm install -D @deepseek-ai/cordis@4.1.0
```

Keep the `file:` dependency absolute in the Consumer's `package.json` before packing. `npm install /absolute/path/to/the.tgz` alone saves a relative path, which won't resolve from the installed Harness profile.

Import only `dsh-azure-auth/contract`. The [standalone Consumer fixture](test/fixtures/release-consumer.mts) demonstrates typed service injection and event listeners; it is a smoke test, not an example of the [Consumer status UI](docs/contract.md#6-compatibility). Inside an injecting fiber, check `contractVersion` before subscribing to events or using `current()`; the release candidate returns `undefined`. Use `isAzureAuthError` for known structured errors, not `instanceof`.

For an installed bridge smoke test, add the packed Consumer to the **same profile** as Azure Account (`dsh plugin --profile web add /absolute/path/to/consumer.tgz -w`). The Consumer's npm dependency does not replace the direct profile install. Only the provider's bundle inserts `azure-auth`, and the Consumer's bundle inserts only itself. Keep both local tarballs available during local installation; replace the local dependency reference with a distributable one before releasing the bridge.

Run `npm run test:release` in this repo to pack and install both artifacts from scratch and verify the disconnected state through the Consumer. The test needs `dsh` and Chrome; set `DSH_BIN` or `CHROMIUM_BIN` to override the executables. `npm test` also runs the earlier, synthetic [installation spike](docs/installation-spike.md).
