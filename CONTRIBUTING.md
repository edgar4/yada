# Contributing

Issues and pull requests are welcome. For anything larger than a fix, open an issue first so the design can be agreed.

## Rules

- **Synthetic data only.** Never commit real conversations, personal data or API keys, including in tests, fixtures, evals and issue reports. Tests use `createFakeProvider` and need no provider credentials.
- **Record breaking changes.** Changes to the public API, HTTP contract, events, configuration or stored data go in [docs/upgrading.md](docs/upgrading.md) under "Unreleased", with what to change.
- **Keep stored data readable.** Storage changes must read data written by the previous release and migrate it forward. Never edit or reorder existing migrations.
- **One provider configuration.** Model settings use `YADA_LLM_*` only; do not add provider-specific options or env vars.
- **Respect the boundaries.** `core` does not import providers or integrations ([docs/architecture.md](docs/architecture.md#boundaries)). Optional dependencies stay optional and load through `optionalImport`.
- Prefer small, explicit code. Comment only what the code cannot say. Lint findings are fixed, not suppressed.

## Checks

```sh
nvm use
npm ci
npx playwright install chromium
npm run check         # what CI runs: format, lint, typecheck, tests with coverage, build
npm run test:package  # installs the packed tarball and the starter
```

Changes to `src/storage/` or `src/service/` must also pass the storage tests on Postgres and MySQL. Keep the databases in memory, since tests create and migrate a database each:

```sh
docker run -d --rm --name yada-test-pg --tmpfs /var/lib/postgresql/data -e POSTGRES_PASSWORD=yada-test -e POSTGRES_DB=yada_test -p 55432:5432 postgres:17
docker run -d --rm --name yada-test-my --tmpfs /var/lib/mysql -e MYSQL_ROOT_PASSWORD=yada-test -e MYSQL_DATABASE=yada_test -p 53306:3306 mysql:8.4
export YADA_TEST_POSTGRES_URL=postgres://postgres:yada-test@127.0.0.1:55432/yada_test
export YADA_TEST_MYSQL_URL=mysql://root:yada-test@127.0.0.1:53306/yada_test?allowPublicKeyRetrieval=true
npm test
```

Report security issues privately as described in [SECURITY.md](SECURITY.md).

By contributing you agree that your contribution is licensed under the MIT License.
