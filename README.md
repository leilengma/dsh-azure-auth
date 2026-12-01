# dsh-azure-auth
Proposed Azure Account settings plugin for DeepSeek Harness. It owns one Azure CLI connection per Harness profile; other host plugins request tenant-scoped tokens without implementing sign-in.

- [Plugin communication and TypeScript contract (v1)](docs/contract.md)
- [Implementation plan and acceptance tests](docs/specs/azure-auth-plugin.md)
- [Packed installation spike and reproduction](docs/installation-spike.md)
- [Why a separate plugin?](docs/adr/0001-shared-azure-connection-plugin.md)
- [Glossary](GLOSSARY.md)

## Install with a Consumer

Once compatible provider and Consumer release artifacts are available, install both into the same Harness profile. For local release candidates, use the packed tarballs (not workspace links):

```sh
dsh plugin --profile web add /absolute/path/to/dsh-azure-auth.tgz -w
dsh plugin --profile web add /absolute/path/to/consumer.tgz -w
dsh web
```

Open **Azure Account** to manage the shared connection. Install the provider only once per profile, even if you have multiple Consumers. A Consumer's npm dependency on `dsh-azure-auth` does not replace the direct profile install. Only the provider's bundle inserts the `azure-auth` entry; do not add it manually. The installation spike uses synthetic fixtures, not a released provider or a real Azure connection.
