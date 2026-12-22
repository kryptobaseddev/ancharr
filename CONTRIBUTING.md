# Contributing to Ancharr

You retain ownership of your original work. By submitting it for inclusion in Ancharr, you agree to license it under the [GNU Affero General Public License, version 3 only](LICENSE) (`AGPL-3.0-only`).

- Submit only material you own or have permission to contribute. Identify third-party material and preserve its license and notices.
- Keep the change focused and include the checks you ran and any remaining limitations.
- Use synthetic fixtures. Keep credentials, private inventories, personal data and real subscriptions out of patches, screenshots and logs.

## Report a security issue

Use [GitHub private vulnerability reporting](https://github.com/kryptobaseddev/ancharr/security/advisories/new) to contact the maintainers. Keep details, reproduction steps and affected private data out of public issues, pull requests and logs.

## Set up a development checkout

Use Node.js 22.12 or newer on macOS or Linux. From the root of a clean checkout, install pnpm 12.6.0 if needed, install the locked dependencies and start the development server.

```sh
npm install --global pnpm@12.6.0
pnpm install --frozen-lockfile
cp -n .env.example .env.local
pnpm dev
```

Open `http://localhost:3000` on the development machine. Explore the sample dashboard or create a local owner using the one-time code in `data/.setup-code`. Keep that code, `.env.local`, generated secrets, the SQLite database and `kb/local/` private. Leave provider and cloud credentials empty.

## Verify a change

Run the checks relevant to your change. The example below covers the authentication handler.

```sh
pnpm check
pnpm typecheck
pnpm exec vitest run src/lib/better-auth.test.ts
pnpm exec vitest related --run src/lib/better-auth.server.ts
pnpm build
```

Replace the example paths with the files you changed and add focused regression coverage for new behavior. Verify browser and provider changes manually with mock services and an isolated local inventory. Keep personal databases and live providers separate from contributor tests.

For changes to Docker packaging or upgrade scripts, also run `pnpm exec vitest run src/lib/deploy/packaging.test.ts`.
