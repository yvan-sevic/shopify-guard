import fs from "node:fs/promises";
import path from "node:path";

const SERVER_FRAMEWORK_PACKAGES = new Set([
  "@shopify/shopify-app-remix",
  "@shopify/shopify-app-react-router",
  "@shopify/shopify-app-express",
  "@remix-run/node",
  "@remix-run/serve",
  "@remix-run/cloudflare",
  "@react-router/node",
  "@react-router/serve",
  "express",
  "fastify",
  "koa",
  "hono",
  "next",
  "nuxt",
  "@nestjs/core",
]);

export function normalizeRepoKind(value) {
  if (value === "extension" || value === "remix") return value;
  return null;
}

export function normalizeRepoDistribution(value) {
  if (value === "public" || value === "custom") return value;
  return null;
}

const SHOPIFY_SERVER_CANDIDATES = [
  "app/shopify.server.ts",
  "app/shopify.server.js",
  "src/shopify.server.ts",
  "src/shopify.server.js",
  "shopify.server.ts",
  "shopify.server.js",
  "server/shopify.ts",
  "server/shopify.js",
  "web/shopify.ts",
  "web/shopify.js",
];

export async function readShopifyServerSource(repoPath) {
  for (const rel of SHOPIFY_SERVER_CANDIDATES) {
    const content = await readText(path.join(repoPath, rel));
    if (content) return content;
  }
  return "";
}

export function detectRepoDistributionFromSignals({ toml = null, serverSource = "" } = {}) {
  const source = String(serverSource || "");
  const tomlText = String(toml || "");

  if (
    /\bAppDistribution\.(SingleMerchant|ShopifyAdmin)\b/.test(source) ||
    /\bdistribution\s*:\s*["'](single_merchant|shopify_admin|custom)["']/i.test(source) ||
    /\bisCustomStoreApp\s*:\s*true\b/.test(source) ||
    /\badminApiAccessToken\b/.test(source)
  ) {
    return "custom";
  }

  const hasComplianceWebhooks =
    /\bcompliance_topics\s*=/i.test(tomlText) ||
    /["'](customers\/data_request|customers\/redact|shop\/redact)["']/i.test(tomlText);
  const hasAppBilling = /\bBillingInterval\b/.test(source) || /\bbilling\s*:\s*\{/.test(source);

  if (hasComplianceWebhooks || hasAppBilling) {
    return "public";
  }

  return "custom";
}

export function parseExtensionType(toml) {
  if (!toml) return null;
  const match = toml.match(/^\s*type\s*=\s*"([^"]+)"/m);
  return match ? match[1] : null;
}

export function parseApplicationUrl(toml) {
  if (!toml) return null;
  const match = toml.match(/^\s*application_url\s*=\s*"([^"]+)"/m);
  return match ? match[1].trim() : null;
}

export function isPlaceholderAppUrl(url) {
  if (!url) return true;
  return /^https?:\/\/(example\.com|shopify\.dev\/apps\/default-app-home|localhost|127\.0\.0\.1)(\/|$|:)/i.test(url);
}

export function hasServerFramework(pkg) {
  if (!pkg || typeof pkg !== "object") return false;
  const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
  return Object.keys(deps).some((name) => SERVER_FRAMEWORK_PACKAGES.has(name));
}

async function readText(filePath) {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch {
    return null;
  }
}

async function readJson(filePath) {
  const text = await readText(filePath);
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export async function collectAppExtensions(repoPath) {
  const dir = path.join(repoPath, "extensions");
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const extensions = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const toml = await readText(path.join(dir, entry.name, "shopify.extension.toml"));
    if (!toml) continue;
    extensions.push({
      handle: entry.name,
      type: parseExtensionType(toml),
    });
  }
  return extensions;
}

export function detectRepoKindFromSignals({ pkg = null, toml = null, extensions = [] } = {}) {
  const hasExtensions = Array.isArray(extensions) && extensions.length > 0;
  if (!hasExtensions) return "remix";
  if (!hasServerFramework(pkg)) return "extension";
  if (toml && isPlaceholderAppUrl(parseApplicationUrl(toml))) return "extension";
  return "remix";
}

export async function detectRepoKind(repoPath) {
  const [pkg, toml, extensions, serverSource] = await Promise.all([
    readJson(path.join(repoPath, "package.json")),
    readText(path.join(repoPath, "shopify.app.toml")),
    collectAppExtensions(repoPath),
    readShopifyServerSource(repoPath),
  ]);
  const kind = detectRepoKindFromSignals({ pkg, toml, extensions });
  const distribution = detectRepoDistributionFromSignals({ toml, serverSource });
  return {
    kind,
    distribution,
    extensions,
    hasExtensions: extensions.length > 0,
    hasServerFramework: hasServerFramework(pkg),
  };
}

export function classifyAppDistribution(app, repos) {
  const explicit = normalizeRepoDistribution(app.distributionOverride);
  if (explicit) return explicit;
  const declared = normalizeRepoDistribution(app.distribution);
  if (declared) return declared;
  const scanned = (repos || []).filter((repo) => repo && repo.exists !== false);
  if (scanned.some((repo) => repo.detectedDistribution === "public")) {
    return "public";
  }
  return "custom";
}

export function classifyAppKind(app, repos) {
  const explicit = normalizeRepoKind(app.kindOverride);
  if (explicit) return explicit;
  if (app.kind === "extension") return "extension";
  const scanned = (repos || []).filter((repo) => repo && repo.exists !== false);
  if (scanned.length > 0 && scanned.every((repo) => repo.detectedKind === "extension")) {
    return "extension";
  }
  const surfaces = app.surfaces || [];
  if (surfaces.length > 0 && surfaces.every((s) => s === "function" || s === "script")) {
    return "extension";
  }
  return normalizeRepoKind(app.kind) || "remix";
}
