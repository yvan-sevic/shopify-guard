import fs from "node:fs/promises";
import path from "node:path";
import { isBehind } from "./semver.js";
import { viaLabel } from "./breaches.js";
import { analyzeUsedPackages, filterUsedDirectDeps } from "./usage.js";
import { collectLockPackages, lockedVersion, packageManagerCommands, readLockfile } from "./lockfile.js";
import {
  classifyAppDistribution,
  classifyAppKind,
  collectAppExtensions,
  detectRepoDistributionFromSignals,
  detectRepoKindFromSignals,
  readShopifyServerSource,
} from "./repo-kind.js";

export const WATCHED_PACKAGES = [
  "@shopify/shopify-api",
  "@shopify/shopify-app-remix",
  "@shopify/shopify-app-react-router",
  "@shopify/shopify-app-express",
  "@shopify/shopify-app-session-storage-prisma",
  "@shopify/shopify-app-session-storage-redis",
];

const SENSITIVE_SCOPES = new Set([
  "write_orders",
  "read_all_orders",
  "read_customers",
  "write_customers",
  "write_script_tags",
  "write_checkouts",
  "write_discounts",
  "write_price_rules",
  "write_themes",
  "write_fulfillments",
]);

const API_MONTHS = {
  january: "01",
  april: "04",
  july: "07",
  october: "10",
};

const SECRET_PATTERNS = [
  { label: "Shopify Admin token (shpat_)", regex: /\bshpat_[a-fA-F0-9]{20,}\b/ },
  { label: "Shopify Shared Secret (shpss_)", regex: /\bshpss_[a-fA-F0-9]{20,}\b/ },
  { label: "Shopify Custom App token (shpca_)", regex: /\bshpca_[a-fA-F0-9]{20,}\b/ },
  { label: "Shopify Partner token (shppa_)", regex: /\bshppa_[a-fA-F0-9]{20,}\b/ },
];

const SKIP_DIRS = new Set(["node_modules", ".git", "build", "dist", ".cache", ".next", ".remix", "coverage"]);
const SCAN_EXTS = new Set([".js", ".mjs", ".cjs", ".ts", ".jsx", ".tsx", ".json", ".toml", ".yml", ".yaml"]);

function parseTomlApiVersion(toml) {
  if (!toml) return null;
  const match = toml.match(/^\s*api_version\s*=\s*"(\d{4}-\d{2})"/m);
  return match ? match[1] : null;
}

function parseEmbedded(toml) {
  if (!toml) return false;
  const head = toml.split(/\[pos\]/)[0];
  return /^\s*embedded\s*=\s*true/m.test(head);
}

function emptyAdvisorySurface() {
  return {
    embedded: false,
    usesOnlineTokens: false,
    getCurrentId: false,
    authenticateAdmin: false,
    appProxyHelpers: false,
    posAuth: false,
    validateAuthenticatedSession: false,
    tokenExchange: false,
    restResources: false,
    restCalls: false,
    removeRest: false,
    boundaryError: false,
    untrustedThrownResponse: false,
  };
}

function noteAdvisorySurface(surface, text) {
  if (/\bgetCurrentId\s*\(/.test(text)) surface.getCurrentId = true;
  if (/authenticate\.admin\s*\(/.test(text)) surface.authenticateAdmin = true;
  if (/authenticate\.public\.appProxy\s*\(/.test(text) || /signator\s*:\s*['"]appProxy['"]/.test(text)) {
    surface.appProxyHelpers = true;
  }
  if (/authenticate\.(?:public\.)?pos\s*\(/.test(text)) surface.posAuth = true;
  if (/\bvalidateAuthenticatedSession\s*\(/.test(text)) surface.validateAuthenticatedSession = true;
  if (/tokenExchange\s*:\s*true/.test(text)) surface.tokenExchange = true;
  if (/\brestResources\b/.test(text) || /\badmin\.rest\b/.test(text) || /\bshopify\.rest\b/.test(text)) {
    surface.restResources = true;
  }
  if (/\badmin\.rest\b/.test(text) || /\bshopify\.rest\b/.test(text)) {
    surface.restCalls = true;
  }
  if (/removeRest\s*:\s*true/.test(text)) surface.removeRest = true;
  if (/boundary\.error\s*\(/.test(text)) surface.boundaryError = true;
  if (/useOnlineTokens\s*:\s*true/.test(text)) surface.usesOnlineTokens = true;
  const throws = text.matchAll(/throw\s+new\s+Response\s*\(([\s\S]*?)\)/g);
  for (const match of throws) {
    const arg = match[1].trim();
    if (!arg || arg === "null" || /^["'][^"'\\]*["']\s*(,|$)/.test(arg)) continue;
    surface.untrustedThrownResponse = true;
  }
}

async function scanAdvisorySurface(repoPath, toml) {
  const surface = emptyAdvisorySurface();
  surface.embedded = parseEmbedded(toml);

  async function walk(dir, depth) {
    if (depth > 4) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (![".js", ".mjs", ".cjs", ".ts", ".jsx", ".tsx"].includes(ext)) continue;
      try {
        const stat = await fs.stat(full);
        if (stat.size > 200 * 1024) continue;
        noteAdvisorySurface(surface, await fs.readFile(full, "utf8"));
      } catch {
        // ignore unreadable files
      }
    }
  }

  await walk(repoPath, 0);
  return surface;
}

function parseTomlScopes(toml) {
  if (!toml) return [];
  const match = toml.match(/^\s*scopes\s*=\s*"([^"]*)"/m);
  if (!match) return [];
  return match[1]
    .split(",")
    .map((scope) => scope.trim())
    .filter(Boolean);
}

async function parseCodeApiVersion(repoPath) {
  const candidates = [
    "app/shopify.server.js",
    "app/shopify.server.ts",
    "app/shopify.server.jsx",
    "app/shopify.server.tsx",
    "src/shopify.server.js",
    "src/shopify.server.ts",
    "server/shopify.js",
    "server/shopify.ts",
    "index.js",
    "server.js",
    "app.js",
  ];
  for (const rel of candidates) {
    const text = await readText(path.join(repoPath, rel));
    if (!text) continue;
    const enumMatch = text.match(/ApiVersion\.(January|April|July|October)(\d{2})\b/);
    if (enumMatch) {
      const month = API_MONTHS[enumMatch[1].toLowerCase()];
      return { version: `20${enumMatch[2]}-${month}`, file: rel };
    }
    const strMatch = text.match(/apiVersion\s*[:=]\s*["'](\d{4}-\d{2})["']/);
    if (strMatch) {
      return { version: strMatch[1], file: rel };
    }
  }
  return null;
}

function analyzeApiVersions(tomlVersion, codeInfo) {
  const versions = [tomlVersion, codeInfo?.version].filter(Boolean);
  if (!versions.length) return null;
  const oldest = [...versions].sort()[0];
  const [yearStr, monthStr] = oldest.split("-");
  const year = Number(yearStr);
  const month = Number(monthStr);
  if (!Number.isFinite(year) || !Number.isFinite(month)) return null;
  // Shopify supports each quarterly API version for 12 months.
  const sunsetDate = `${year + 1}-${String(month).padStart(2, "0")}-01`;
  const target = new Date(`${sunsetDate}T00:00:00Z`);
  const daysUntilSunset = Math.ceil((target - new Date()) / (24 * 60 * 60 * 1000));
  const status = daysUntilSunset < 0 ? "sunset" : daysUntilSunset <= 90 ? "soon" : "current";
  return {
    toml: tomlVersion || null,
    code: codeInfo?.version || null,
    codeFile: codeInfo?.file || null,
    oldest,
    sunsetDate,
    daysUntilSunset,
    status,
  };
}

async function scanSecretsAndEnv(repoPath) {
  const findings = [];
  const gitignore = (await readText(path.join(repoPath, ".gitignore"))) || "";
  const envNames = [".env", ".env.production", ".env.local"];
  const gitignoreCoversEnv = /(^|\r?\n)\s*\.env(\*|\..*|\s|$)/m.test(gitignore);
  for (const name of envNames) {
    try {
      await fs.access(path.join(repoPath, name));
      if (!gitignoreCoversEnv) {
        findings.push({ kind: "env-unignored", file: name, label: `${name} exists and is not covered by .gitignore` });
      }
    } catch {
      // not present
    }
  }

  async function walk(dir, depth) {
    if (depth > 3) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
      } else if (entry.isFile()) {
        if (entry.name === "package-lock.json" || entry.name === "yarn.lock" || entry.name === "pnpm-lock.yaml") continue;
        if (entry.name.startsWith(".env")) continue;
        const ext = path.extname(entry.name).toLowerCase();
        if (!SCAN_EXTS.has(ext)) continue;
        try {
          const stat = await fs.stat(full);
          if (stat.size > 200 * 1024) continue;
          const text = await fs.readFile(full, "utf8");
          for (const pattern of SECRET_PATTERNS) {
            if (pattern.regex.test(text)) {
              findings.push({
                kind: "token",
                file: path.relative(repoPath, full).replace(/\\/g, "/"),
                label: pattern.label,
              });
            }
          }
        } catch {
          // ignore unreadable
        }
      }
    }
  }

  await walk(repoPath, 0);
  return findings;
}

function extractCallArgs(text, openParenIndex) {
  let depth = 0;
  for (let i = openParenIndex; i < text.length; i += 1) {
    const char = text[i];
    if (char === "(") depth += 1;
    else if (char === ")") {
      depth -= 1;
      if (depth === 0) return text.slice(openParenIndex + 1, i);
    }
  }
  return null;
}

function readBoolOption(args, name, defaultValue) {
  if (args == null) return { unknown: true };
  const trimmed = args.trim();
  if (!trimmed) return { value: defaultValue, unknown: false };
  if (!trimmed.startsWith("{")) return { unknown: true };
  const match = trimmed.match(new RegExp(`(?:^|[,{\\s])${name}\\s*:\\s*(true|false)\\b`));
  if (match) return { value: match[1] === "true", unknown: false };
  if (new RegExp(`\\b${name}\\b`).test(trimmed)) return { unknown: true };
  return { value: defaultValue, unknown: false };
}

function noteBodyParserSurface(surface, text) {
  if (/require\s*\(\s*['"]body-parser['"]\s*\)/.test(text) || /from\s*['"]body-parser['"]/.test(text)) {
    surface.importedBodyParser = true;
  }

  const callRe = /\b(?:express|bodyParser|bodyparser|parser)\s*\.\s*(json|urlencoded|raw|text)\s*\(|require\s*\(\s*['"]body-parser['"]\s*\)\s*\.\s*(json|urlencoded|raw|text)\s*\(/g;
  let match;
  while ((match = callRe.exec(text))) {
    const kind = match[1] || match[2];
    const args = extractCallArgs(text, match.index + match[0].length - 1);
    surface.sawParserCall = true;
    const inflate = readBoolOption(args, "inflate", true);
    if (inflate.unknown) surface.undetermined = true;
    else if (inflate.value) surface.inflateEnabled = true;

    if (kind === "urlencoded") {
      const extended = readBoolOption(args, "extended", true);
      if (extended.unknown) surface.undetermined = true;
      else if (extended.value) surface.urlencodedExtended = true;
    }
  }
}

async function scanBodyParserSurface(repoPath) {
  const surface = {
    importedBodyParser: false,
    sawParserCall: false,
    urlencodedExtended: false,
    inflateEnabled: false,
    undetermined: false,
  };

  async function walk(dir, depth) {
    if (depth > 4) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (![".js", ".mjs", ".cjs", ".ts", ".jsx", ".tsx"].includes(ext)) continue;
      try {
        const stat = await fs.stat(full);
        if (stat.size > 200 * 1024) continue;
        noteBodyParserSurface(surface, await fs.readFile(full, "utf8"));
      } catch {
        // ignore unreadable files
      }
    }
  }

  await walk(repoPath, 0);
  if (surface.importedBodyParser && !surface.sawParserCall) surface.undetermined = true;
  return {
    urlencodedExtended: surface.urlencodedExtended,
    inflateEnabled: surface.inflateEnabled,
    undetermined: surface.undetermined,
  };
}

function collectDirectDeps(pkg, lock) {
  if (!pkg || !lock?.packages) return [];
  const skip = new Set([...WATCHED_PACKAGES, "vite"]);
  const seen = new Set();
  const list = [];
  for (const [group, dev] of [
    [pkg.dependencies || {}, false],
    [pkg.devDependencies || {}, true],
  ]) {
    for (const name of Object.keys(group)) {
      if (skip.has(name) || seen.has(name)) continue;
      const version = lockedVersion(lock, name);
      if (!version) continue;
      seen.add(name);
      list.push({ name, version, dev });
    }
  }
  return list;
}

function checkNodeEnginesMismatch(pkg, nodeImage) {
  const engines = pkg?.engines?.node || null;
  if (!engines || !nodeImage?.major) return null;
  const mentionsMajor = new RegExp(`\\b${nodeImage.major}\\b`).test(engines);
  const gteMatch = engines.match(/>=\s*(\d+)/);
  const minMajor = gteMatch ? Number(gteMatch[1]) : null;
  const incompatible = (minMajor && nodeImage.major < minMajor) || (!minMajor && !mentionsMajor);
  return {
    engines,
    docker: nodeImage.image,
    mismatch: Boolean(incompatible),
  };
}

async function readJson(filePath) {
  try {
    return JSON.parse(await fs.readFile(filePath, "utf8"));
  } catch {
    return null;
  }
}

async function readText(filePath) {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch {
    return null;
  }
}

function declaredVersion(pkg, packageName) {
  return (
    pkg?.dependencies?.[packageName] ||
    pkg?.devDependencies?.[packageName] ||
    null
  );
}

function nodeFromDockerfile(text) {
  if (!text) return null;
  const match = text.match(/^FROM node:([^\s]+)/m);
  if (!match) return null;
  const image = match[1];
  const major = Number(String(image).match(/^([0-9]+)/)?.[1]);
  return Number.isFinite(major) ? { major, image: `node:${image}` } : null;
}

function nodeEol(nodeImage, cycles = []) {
  if (!nodeImage?.major) return null;
  const major = nodeImage.major;
  const extra = { major, image: nodeImage.image };
  const cycle = (cycles || []).find((item) => String(item.cycle) === String(major));
  if (cycle) {
    const eolValue = cycle.eol;
    const eolDate = eolValue === true ? new Date(0) : eolValue ? new Date(eolValue) : null;
    const eol = eolValue === true || (eolDate && !Number.isNaN(eolDate.getTime()) && eolDate < new Date());
    return {
      ...extra,
      eol: Boolean(eol),
      latest: cycle.latest || null,
      eolDate: eolValue === true ? null : eolValue || null,
      label: eol ? `Node ${major} is end-of-life` : `Node ${major}`,
    };
  }
  if (major % 2 === 1) return { ...extra, eol: true, label: `Node ${major} is end-of-life` };
  return { ...extra, eol: false, label: `Node ${major}` };
}

export async function scanRepo(githubRoot, repoName, patched, options = {}) {
  const repoPath = path.join(githubRoot, repoName);
  const pkg = await readJson(path.join(repoPath, "package.json"));
  const lock = await readLockfile(repoPath, pkg);
  const docker = await readText(path.join(repoPath, "Dockerfile"));
  const toml = await readText(path.join(repoPath, "shopify.app.toml"));
  const packages = [];

  for (const name of WATCHED_PACKAGES) {
    const locked = lockedVersion(lock, name);
    const declared = declaredVersion(pkg, name);
    if (!locked && !declared) continue;
    const installed = locked || null;
    const target = patched[name] || null;
    packages.push({
      name,
      declared,
      locked: installed,
      patched: target,
      behind: installed && target ? isBehind(installed, target) : Boolean(target && declared),
      unlocked: !lock,
    });
  }

  const extraDeps = [];
  if (pkg?.dependencies) {
    for (const [name, version] of Object.entries(pkg.dependencies)) {
      if (["express", "jsonwebtoken", "jose", "axios", "node-fetch"].includes(name)) {
        extraDeps.push({
          name,
          declared: version,
          locked: lockedVersion(lock, name),
        });
      }
    }
  }

  const nodeImage = nodeFromDockerfile(docker);
  const lockPackages = collectLockPackages(lock);
  const declaredDirectDeps = collectDirectDeps(pkg, lock);
  let usage = { used: new Set(), undetermined: true };
  try {
    usage = await analyzeUsedPackages(repoPath, pkg, lock);
  } catch {
    usage = { used: new Set(), undetermined: true };
  }
  const directDeps = filterUsedDirectDeps(declaredDirectDeps, usage);
  const tomlApiVersion = parseTomlApiVersion(toml);
  const codeApiVersion = await parseCodeApiVersion(repoPath);
  const apiVersions = analyzeApiVersions(tomlApiVersion, codeApiVersion);
  const scopes = parseTomlScopes(toml);
  const sensitiveScopes = scopes.filter((scope) => SENSITIVE_SCOPES.has(scope));
  const secretIssues = pkg || toml ? await scanSecretsAndEnv(repoPath) : [];
  const nodeEngines = checkNodeEnginesMismatch(pkg, nodeImage);
  const extensions = await collectAppExtensions(repoPath);
  const detectedKind = detectRepoKindFromSignals({ pkg, toml, extensions });
  const serverSource = await readShopifyServerSource(repoPath);
  const detectedDistribution = detectRepoDistributionFromSignals({ toml, serverSource });
  const advisorySurface = pkg || toml ? await scanAdvisorySurface(repoPath, toml) : emptyAdvisorySurface();
  const bodyParserSurface = pkg ? await scanBodyParserSurface(repoPath) : { urlencodedExtended: false, inflateEnabled: false, undetermined: true };

  const viteLocked = lockPackages.filter((entry) => entry.name === "vite");
  const viteDeclared = declaredVersion(pkg, "vite");
  const vite = viteLocked.length
    ? viteLocked
        .map((entry) => {
          const via = viaLabel(entry.path);
          return {
            name: "vite",
            declared: via ? null : viteDeclared,
            locked: entry.version,
            via,
            patched: null,
            behind: false,
            reference: Boolean(via),
            unlocked: false,
          };
        })
        .sort((a, b) => Number(a.reference) - Number(b.reference))
    : viteDeclared
      ? [
          {
            name: "vite",
            declared: viteDeclared,
            locked: null,
            via: null,
            patched: null,
            behind: false,
            reference: false,
            unlocked: !lock,
          },
        ]
      : [];

  return {
    repo: repoName,
    path: repoPath,
    exists: Boolean(pkg || toml),
    hasLockfile: Boolean(lock),
    lockfileType: lock?.type || null,
    lockfileName: lock?.filename || null,
    shopifyApp: Boolean(toml),
    extensions,
    detectedKind,
    detectedDistribution,
    advisorySurface,
    bodyParserSurface,
    node: nodeEol(nodeImage, options.nodeCycles),
    apiVersions,
    hygiene: {
      scopes,
      sensitiveScopes,
      secretIssues,
      nodeEngines,
    },
    packages,
    vite,
    directDeps,
    cves: [],
    extraDeps,
    lockPackages,
  };
}

export async function scanInventory(inventory, options = {}) {
  const apps = [];
  for (const app of inventory.apps) {
    const repos = [];
    for (const repo of app.repos) {
      repos.push(await scanRepo(inventory.githubRoot, repo, inventory.patched || {}, options));
    }
    const classified = {
      ...app,
      kind: classifyAppKind(app, repos),
      distribution: classifyAppDistribution(app, repos),
    };
    const findings = [];
    for (const repo of repos) {
      if (!repo.exists) {
        findings.push({
          severity: "high",
          title: `${repo.repo} was not found`,
          detail: repo.path,
        });
      }
      if (repo.exists && repo.shopifyApp && !repo.hasLockfile) {
        findings.push({
          severity: "high",
          title: `${repo.repo} has no lockfile`,
          detail: "Installed versions cannot be matched reliably until package-lock.json, yarn.lock, or pnpm-lock.yaml exists.",
          fix: {
            steps: [`Run npm install, yarn install, or pnpm install in ${repo.repo} and commit the generated lockfile.`],
            command: "npm install",
          },
        });
      }
      if (repo.node?.eol) {
        const extension = classified.kind === "extension";
        findings.push({
          severity: extension ? "low" : "medium",
          title: `${repo.repo}: ${repo.node.label}`,
          detail: extension
            ? "Low priority: this Node line is on the Remix app shell. Shopify-hosted theme extensions do not run this Docker image."
            : "The Docker image uses an unsupported Node.js line.",
          fix: {
            steps: extension
              ? [
                  "Leave this until you next change the embedded admin. Shopify-hosted theme extensions do not run this Node image.",
                  "When you do, change the Dockerfile base image to node:22-alpine (or node:24-alpine) and set \"engines\": { \"node\": \">=22\" } in package.json.",
                ]
              : [
                  "Change the Dockerfile base image to node:22-alpine (or node:24-alpine).",
                  "Set \"engines\": { \"node\": \">=22\" } in package.json so Heroku builds match.",
                  "Rebuild and smoke-test before deploying.",
                ],
            command: "FROM node:22-alpine",
          },
        });
      }
      if (repo.apiVersions && (repo.apiVersions.status === "sunset" || repo.apiVersions.status === "soon")) {
        const av = repo.apiVersions;
        const parts = [];
        if (av.toml) parts.push(`shopify.app.toml: ${av.toml}`);
        if (av.code) parts.push(`${av.codeFile || "code"}: ${av.code}`);
        const isSunset = av.status === "sunset";
        const extension = classified.kind === "extension";
        findings.push({
          severity: extension ? "low" : isSunset ? "high" : "medium",
          title: `${repo.repo}: Shopify API ${av.oldest} ${isSunset ? "is sunset" : "sunsets soon"}`,
          detail: extension
            ? `${parts.join(" · ")}. Low priority: this date is on the Remix app shell. Theme assets, Liquid, and the app proxy do not use webhooks.api_version or ApiVersion. Support window ended${isSunset ? "" : "s"} ${av.sunsetDate}.`
            : `${parts.join(" · ")}. Support window ended${isSunset ? "" : "s"} ${av.sunsetDate}.`,
          fix: extension
            ? {
                steps: [
                  "Leave this until you next change the embedded admin. Theme assets, Liquid, and the app proxy do not read webhooks.api_version or ApiVersion.",
                  "When you do, set webhooks.api_version in shopify.app.toml and ApiVersion in the Remix server to the same supported quarterly release.",
                ],
              }
            : {
                steps: [
                  "Update webhooks.api_version in shopify.app.toml to a supported quarterly release (e.g. 2026-07 or 2026-10).",
                  av.code ? `Update apiVersion in ${av.codeFile} to match the same release.` : "Confirm any GraphQL/REST calls use the same quarterly API version.",
                  "Run shopify app deploy after testing webhooks and Admin API queries.",
                ],
              },
        });
      }
      if (repo.hygiene?.scopes?.includes("write_script_tags")) {
        findings.push({
          severity: "high",
          title: `${repo.repo}: uses write_script_tags scope`,
          detail: options.scriptTagDeadline
            ? `Shopify stops loading ScriptTags on ${options.scriptTagDeadline}. Migrate to a theme app extension or web pixel.`
            : "Shopify is retiring storefront ScriptTags. Migrate to a theme app extension or web pixel.",
          fix: {
            steps: [
              "Replace any ScriptTag injection with a Theme App Extension block or Web Pixel.",
              "Remove write_script_tags from [access_scopes] in shopify.app.toml and redeploy.",
            ],
          },
        });
      }
      for (const secret of repo.hygiene?.secretIssues || []) {
        findings.push({
          severity: "high",
          title: `${repo.repo}: ${secret.kind === "token" ? "Hardcoded Shopify token" : "Unignored .env file"}`,
          detail: `${secret.label} in ${secret.file}.`,
          fix: {
            steps:
              secret.kind === "token"
                ? [
                    `Remove the hardcoded credential from ${secret.file} and load it from process.env.`,
                    "Rotate the exposed token in Shopify Partners / Admin immediately.",
                  ]
                : [
                    "Add .env and .env.* to .gitignore.",
                    `Confirm ${secret.file} is not tracked in git history (git ls-files ${secret.file}).`,
                  ],
          },
        });
      }
      if (repo.hygiene?.nodeEngines?.mismatch && !repo.node?.eol) {
        findings.push({
          severity: "low",
          title: `${repo.repo}: Node engines vs Dockerfile mismatch`,
          detail: `package.json engines.node is "${repo.hygiene.nodeEngines.engines}" while Dockerfile uses ${repo.hygiene.nodeEngines.docker}.`,
          fix: {
            steps: [
              "Align package.json engines.node with the Node major version in Dockerfile so local, Heroku, and Docker builds match.",
            ],
          },
        });
      }
      for (const pkg of repo.packages) {
        if (pkg.behind) {
          const current = pkg.locked || pkg.declared || "0";
          const major = Number(String(current).replace(/^[^\d]*/, "").split(".")[0]);
          const targetMajor = Number(String(pkg.patched).split(".")[0]);
          const steps = [`Upgrade ${pkg.name} to ${pkg.patched} or later.`];
          if (targetMajor > major) {
            steps.push(
              `This jumps ${targetMajor - major} major version${targetMajor - major > 1 ? "s" : ""}; read the package changelog for breaking changes and test auth, webhooks, and billing before deploying.`
            );
          }
          const pm = packageManagerCommands(repo.lockfileType);
          steps.push("Confirm no older nested copy of @shopify/shopify-api remains in the lockfile.");
          const extensionApp = classified.kind === "extension";
          findings.push({
            severity: extensionApp ? "low" : "high",
            title: `${repo.repo}: ${pkg.name} is behind`,
            detail: extensionApp
              ? `${pkg.locked ? `Locked ${pkg.locked}` : `Declared ${pkg.declared}`}; patched baseline ${pkg.patched}. Low priority: these packages belong to the Remix app shell. Shopify-hosted theme extensions do not use them.`
              : pkg.locked
                ? `Locked ${pkg.locked}; patched baseline ${pkg.patched}`
                : `Declared ${pkg.declared}; patched baseline ${pkg.patched}`,
            fix: {
              steps: extensionApp
                ? [
                    "Leave this until you next change the embedded admin. Shopify-hosted theme extensions do not use these Remix packages.",
                    ...steps,
                  ]
                : steps,
              command: pm.add(`${pkg.name}@^${pkg.patched}`),
            },
          });
        }
      }
    }
    if (app.surfaces?.includes("custom-hmac")) {
      for (const repo of repos) {
        if (!repo.repo.endsWith("-server")) continue;
        findings.push({
          id: `hmac:${repo.repo}`,
          manual: true,
          severity: "high",
          title: `${repo.repo}: custom app-proxy HMAC`,
          detail:
            "This backend verifies app-proxy requests with custom HMAC code, not Shopify's patched helpers. Recheck it against GHSA-r8hc-xqqh-wh38 and GHSA-3h8r-q86m-44c7.",
          fix: {
            steps: [
              "Build the message from every query parameter except signature, sorted by key, with repeated keys joined by commas and no separator between pairs.",
              "Compare with crypto.timingSafeEqual, never ===.",
              "Reject requests whose timestamp is more than a few minutes old.",
              "Or replace the custom code with the patched @shopify/shopify-api appProxy validation.",
            ],
          },
        });
      }
    }
    apps.push({ ...classified, repos, findings });
  }
  return apps;
}
