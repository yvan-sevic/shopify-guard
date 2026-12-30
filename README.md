# shopify-guard

Local security & ops dashboard for Shopify app developers. Zero external dependencies — just Node.js 20+, your local repos, and public security/status feeds.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/dashboard.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/dashboard-light.png" />
  <img alt="shopify-guard dashboard" src="docs/dashboard.png" />
</picture>

> **How it relates to `shopify app security check`:** Shopify's official CLI checker audits a single app's source code (auth, tenant isolation, webhook URLs, XSS, etc.). **shopify-guard** complements it with a multi-repo posture board: SDK advisories, reachable dependency CVEs, API sunsets, hosting status, changelog deadlines, and third-party store app risks.

## Quick start

Requires **Node.js 20+**. No `npm install` step is needed.

```bash
git clone https://github.com/yvan-sevic/shopify-guard.git
cd shopify-guard
npm start
```

Open [http://127.0.0.1:8787](http://127.0.0.1:8787), then:

1. Click **Repos** in the top bar to pick your repositories folder and choose which repos to scan (`package-lock.json`, `yarn.lock`, and `pnpm-lock.yaml` are all supported; each repo is auto-tagged as **Custom** or **Public** and **Remix / Node** or **Extension**, with one-click overrides).
2. Use the **Custom | Public | Both** toggle in the top bar to filter Shopify deadlines, changelog posts, and the **Act now** / **Feed** views for your app distribution.
3. Click **+** on the **Platforms** card to add hosting/infra providers and regions (Shopify components, Fly.io, Render, Vercel, Railway, Heroku, Supabase, Cloudflare, DigitalOcean).
4. Open **Third-party** → **+ Add / manage** to watch the public apps installed on your store.
5. Click **Refresh all** to run a full scan.

Your inventory (`config/inventory.json`), review checkmarks (`data/acks.json`), and scan history (`data/history.json`) are stored locally and gitignored.

## What it watches

### Your apps & dependencies

- **Local Shopify repos & lockfiles** — parses `package-lock.json`, `yarn.lock` (Classic & Berry), and `pnpm-lock.yaml` (v5/v6/v9), auto-classifies each repo as **Remix / Node** vs **Extension** and **Custom** vs **Public** (via `shopify.app.toml` and `shopify.server.*`, with manual overrides), and checks Node.js Docker base images and `engines.node` alignment.
- **Shopify SDK advisories** — tracks `Shopify/shopify-app-js`, GitHub Security Advisories, and OSV, filtered by each advisory's affected code surface (for example `getCurrentId()`, app-proxy helpers, REST calls, or checkout/customer UI extensions).
- **Reachable dependency CVEs** — queries OSV and traces imports/requires from your app entrypoints so unused packages are omitted, and inspects `body-parser` options before reporting its DoS CVEs.
- **Breached packages & runtimes** — flags active OSV malware records, CISA Known Exploited Vulnerabilities (KEV), and Node.js security advisories.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/apps.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/apps-light.png" />
  <img alt="shopify-guard apps view" src="docs/apps.png" />
</picture>

### Platforms, deadlines & third-party store apps

- **Shopify API sunsets & changelog deadlines** — surfaces upcoming breaking changes and deprecation dates from the Shopify developer changelog and Security Hub, filterable by **Custom**, **Public**, or **Both** app distributions.
- **Platform status** — tracks 24-hour status history for Shopify components and your selected hosting providers.
- **Third-party store apps** — monitors Shopify App Store listing availability and public security news for vendor incidents affecting apps installed on your store.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/third-party.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/third-party-light.png" />
  <img alt="shopify-guard third-party store apps" src="docs/third-party.png" />
</picture>

## CLI & tests

```bash
# Output the full JSON report to stdout
npm run scan

# Run unit tests
npm test
```

## Privacy & trust model

- Binds to `127.0.0.1:8787` by default (configurable via `PORT` and `HOST` env vars).
- Zero third-party npm dependencies — nothing to install beyond Node.js 20+.
- Never connects to Shopify Partner Dashboard or Store Admin — no Shopify API tokens required.
- Only reads your selected local repos and public feeds (npm registry, GitHub Advisories, OSV, CISA KEV, Node.js release schedule, provider status pages, Shopify developer changelog, and public App Store pages).

## License

[MIT](LICENSE)
