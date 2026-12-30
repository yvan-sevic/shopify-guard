import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scanInventory, WATCHED_PACKAGES } from "./scan.js";
import { packageManagerCommands } from "./lockfile.js";
import { applyAcks, ensureFindingIds, readAcks } from "./acks.js";

const REPORT_ROOT = path.dirname(fileURLToPath(import.meta.url));
const LAST_REPORT_FILE = path.join(REPORT_ROOT, "..", "data", "last-report.json");
import { applyViteFixes, breachFindings, buildLiveCatalog, lockfilePackages, matchBreaches } from "./breaches.js";
import { discoverInventory } from "./discover.js";
import { recordSnapshot } from "./history.js";
import { queueIssueDelta } from "./issue-delta.js";
import {
  attachVendorIncidents,
  buildActNow,
  classifyDeadlineAudience,
  fetchVendorNewsForApps,
  loadAppListings,
  loadChangelogDeadlines,
  loadChangelogFeedItems,
  loadCisaKev,
  loadNodeAdvisories,
  loadNodeCycles,
  loadNpmLatest,
  loadSecurityDeadlines,
  loadVendorNews,
  upcomingDeadlines,
} from "./live.js";
import {
  classifyChangelogAudience,
  loadChangelog,
  loadDependencyCves,
  loadOsvMatches,
  loadPackageAdvisories,
  loadSecurityNews,
  loadShopifyRepoAdvisories,
  loadShopifyStatus,
  matchAdvisoriesToInstalls,
  mergeAdvisories,
  normalizeAppMode,
} from "./feeds.js";
import {
  attachAllStatusBars,
  evaluatePlatform,
  loadPlatformRaw,
  normalizeSelectedPlatforms,
  normalizeShopifyComponents,
} from "./platforms.js";
import { inferThirdPartyCategory } from "./third-party-catalog.js";

function dependencyCveApplies(vuln, repo) {
  const surface = repo?.bodyParserSurface;
  if (vuln?.id === "GHSA-qwcr-r2fm-qrc7" || vuln?.cve === "CVE-2024-45590") {
    if (!surface || surface.undetermined) return true;
    return Boolean(surface.urlencodedExtended);
  }
  if (vuln?.id === "GHSA-27r3-jxmh-p828" || vuln?.cve === "CVE-2026-111181") {
    if (!surface || surface.undetermined) return true;
    return Boolean(surface.inflateEnabled);
  }
  return true;
}

function daysUntil(dateString) {
  const target = new Date(`${dateString}T00:00:00+08:00`);
  const now = new Date();
  return Math.ceil((target - now) / (24 * 60 * 60 * 1000));
}

function toIso(value) {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function buildNewsFeed({ breaches, thirdParty, advisories, changelog, news }) {
  const items = [];
  const seen = new Set();
  const push = (item) => {
    if (!item?.title || !item.date) return;
    const key = (item.url || item.title).toLowerCase().trim();
    if (seen.has(key)) return;
    seen.add(key);
    items.push(item);
  };

  for (const breach of breaches || []) {
    push({
      id: `breach:${breach.id}`,
      date: toIso(breach.date),
      title: `${breach.tech}: ${breach.title}`,
      summary: breach.summary,
      url: breach.sources?.[0]?.url || "#breached",
      internalHref: "#breached",
      source: "Stack breach",
      category: "breach",
      severity: "high",
    });
  }

  for (const app of thirdParty || []) {
    for (const incident of app.incidents || []) {
      push({
        id: `vendor:${app.name}:${incident.date}`,
        date: toIso(incident.date),
        title: `${app.name}: ${incident.title}`,
        summary: incident.summary,
        url: incident.sources?.[0]?.url || "#third-party",
        internalHref: "#third-party",
        source: "Vendor breach",
        category: "breach",
        severity: "high",
      });
    }
  }

  for (const advisory of (advisories || []).slice(0, 8)) {
    const sev = String(advisory.severity || "").toLowerCase();
    push({
      id: `ghsa:${advisory.id}`,
      date: toIso(advisory.publishedAt),
      title: advisory.summary,
      summary: `${advisory.id}${advisory.cve ? ` · ${advisory.cve}` : ""} · Shopify official JavaScript SDK advisory.`,
      url: advisory.url,
      internalHref: "#hits/shopify",
      source: "Shopify Advisories",
      category: "shopify",
      severity: sev === "critical" || sev === "high" ? "high" : "medium",
    });
  }

  for (const post of changelog || []) {
    const security = /security/i.test(`${post.title} ${(post.categories || []).join(" ")}`);
    push({
      id: `changelog:${post.link || post.title}`,
      date: toIso(post.date),
      title: post.title,
      summary: post.description || "",
      url: post.link,
      internalHref: "#changelog",
      source: "Shopify Changelog",
      category: "shopify",
      audience: post.audience || classifyChangelogAudience(post),
      severity: security ? "high" : "low",
    });
  }

  for (const entry of news || []) {
    push(entry);
  }

  return items
    .sort((left, right) => right.date.localeCompare(left.date))
    .slice(0, 40);
}

const PAGE_SOURCES = {
  local: new Set(["scan"]),
  platforms: new Set(["shopify", "platforms"]),
  feed: new Set(["securityNews", "changelog", "repoAdvisories", "vendorNews"]),
  apps: new Set(["scan", "npmLatest", "nodeCycles", "repoAdvisories", "packageAdvisories", "osv", "depCves", "lockCves", "kev", "nodeAdvisories"]),
  hits: new Set(["scan", "repoAdvisories", "packageAdvisories", "osv", "depCves"]),
  breached: new Set(["scan", "lockCves", "kev", "nodeAdvisories"]),
  "third-party": new Set(["listings", "vendorNews", "securityNews"]),
  "act-now": new Set(["listings", "vendorNews", "securityNews", "securityDeadlines", "changelogFeed", "scan", "npmLatest", "nodeCycles"]),
  changelog: new Set(["changelog"]),
};

const KNOWN_SCOPES = new Set(["all", "dashboard", ...Object.keys(PAGE_SOURCES)]);

let lastSources = null;
let lastReport = null;
let configVersion = 0;
let scanProgress = { running: false, scope: "all", stage: "", done: 0, total: 0, startedAt: 0 };

export function cancelActiveScan() {
  configVersion += 1;
  scanProgress = { ...scanProgress, running: false, stage: "Cancelled" };
}

export async function refreshPlatformsOnly(inventory) {
  configVersion += 1;
  const selectedPlatforms = normalizeSelectedPlatforms(inventory);
  const [shopify, evaluatedPlatforms] = await Promise.all([
    loadShopifyStatus({ fresh: false }).catch((error) => ({ error: error?.message || "Unavailable" })),
    Promise.all(
      selectedPlatforms.map(async (entry) => {
        try {
          const raw = await loadPlatformRaw(entry.id, { fresh: false });
          return evaluatePlatform(entry, raw);
        } catch (error) {
          return evaluatePlatform(entry, { error: error?.message || "Unavailable" });
        }
      })
    ),
  ]);
  const selectedShopifyComponents = normalizeShopifyComponents(inventory);
  const withBars = await attachAllStatusBars(shopify, evaluatedPlatforms, selectedShopifyComponents);
  if (lastSources) {
    lastSources.shopify = { status: "fulfilled", value: shopify };
    lastSources.platforms = { status: "fulfilled", value: evaluatedPlatforms };
    lastSources.withBars = cloneJson(withBars);
  }
  if (!lastReport) {
    try {
      const disk = JSON.parse(await fs.readFile(LAST_REPORT_FILE, "utf8"));
      if (disk && Array.isArray(disk.apps)) lastReport = disk;
    } catch {
      // no cached file yet
    }
  }
  if (lastReport) {
    lastReport.shopify = withBars.shopify;
    lastReport.platforms = withBars.platforms;
    await persistLastReport(lastReport);
  }
  return withBars;
}

export async function syncCachedThirdParty(inventory, addedApps = []) {
  configVersion += 1;
  let newListings = [];
  let newVendorNews = [];
  if (addedApps.length) {
    [newListings, newVendorNews] = await Promise.all([
      loadAppListings(addedApps, { fresh: true }).catch(() => []),
      fetchVendorNewsForApps(addedApps).catch(() => []),
    ]);
  }
  const enrichedAdded = addedApps.length
    ? attachVendorIncidents(addedApps, newVendorNews, newListings)
    : [];
  const enrichedAddedByName = new Map(
    enrichedAdded.map((item) => [String(item.name || "").toLowerCase(), item])
  );

  if (lastSources) {
    if (lastSources.listings?.status === "fulfilled" && newListings.length) {
      const merged = new Map((lastSources.listings.value || []).map((l) => [String(l.name || "").toLowerCase(), l]));
      for (const l of newListings) merged.set(String(l.name || "").toLowerCase(), l);
      lastSources.listings = { status: "fulfilled", value: [...merged.values()] };
    }
    if (lastSources.vendorNews?.status === "fulfilled" && newVendorNews.length) {
      lastSources.vendorNews = {
        status: "fulfilled",
        value: [...(lastSources.vendorNews.value || []), ...newVendorNews],
      };
    }
  }

  if (!lastReport) {
    try {
      const disk = JSON.parse(await fs.readFile(LAST_REPORT_FILE, "utf8"));
      if (disk && Array.isArray(disk.apps)) lastReport = disk;
    } catch {
      // no cached file yet
    }
  }
  if (lastReport) {
    const existingByName = new Map(
      (lastReport.thirdParty || []).map((item) => [String(item.name || "").toLowerCase(), item])
    );
    const nextThirdParty = (inventory.thirdParty || []).map((seed) => {
      const key = String(seed.name || "").toLowerCase();
      const fresh = enrichedAddedByName.get(key);
      if (fresh) return fresh;
      const prev = existingByName.get(key);
      if (prev) {
        const elevated = Boolean(prev.incidents?.length || prev.listing?.unavailable);
        return {
          ...prev,
          name: seed.name,
          vendor: seed.vendor,
          category: prev.category || inferThirdPartyCategory(seed),
          priority: elevated ? "high" : seed.priority,
        };
      }
      return {
        name: seed.name,
        vendor: seed.vendor,
        category: inferThirdPartyCategory(seed),
        priority: seed.priority,
        incidents: [],
        note: "No reported incident",
      };
    });
    lastReport.thirdParty = nextThirdParty;
    lastReport.actNow = buildActNow(nextThirdParty);
    await persistLastReport(lastReport);
    return { thirdParty: lastReport.thirdParty, actNow: lastReport.actNow };
  }
  return { thirdParty: enrichedAdded, actNow: buildActNow(enrichedAdded) };
}

export async function pruneCachedApps(inventory) {
  configVersion += 1;
  const hasExplicit = Array.isArray(inventory?.selectedRepos);
  const selectedSet = new Set((inventory?.selectedRepos || []).map((n) => String(n).toLowerCase()));
  const keepApp = (app) => {
    if (!hasExplicit) return true;
    const repos = app?.repos || [];
    return repos.some((r) => selectedSet.has(String(typeof r === "string" ? r : r.repo).toLowerCase()));
  };
  if (lastSources?.apps) {
    lastSources.apps = lastSources.apps.filter(keepApp);
  }
  if (!lastReport) {
    try {
      const disk = JSON.parse(await fs.readFile(LAST_REPORT_FILE, "utf8"));
      if (disk && Array.isArray(disk.apps)) lastReport = disk;
    } catch {
      // no cached file yet
    }
  }
  if (lastReport && Array.isArray(lastReport.apps)) {
    lastReport.apps = lastReport.apps.filter(keepApp);
    const keptNames = new Set(lastReport.apps.map((a) => a.name));
    if (Array.isArray(lastReport.hits)) {
      lastReport.hits = lastReport.hits.filter((h) => keptNames.has(h.app));
    }
    if (Array.isArray(lastReport.dependencyCves)) {
      lastReport.dependencyCves = lastReport.dependencyCves
        .map((c) => ({ ...c, repos: (c.repos || []).filter((r) => keptNames.has(r.app)) }))
        .filter((c) => c.repos.length);
    }
    await persistLastReport(lastReport);
  }
}

export async function syncCachedAppMode(appMode) {
  const mode = normalizeAppMode(appMode);
  if (!lastReport) {
    try {
      const disk = JSON.parse(await fs.readFile(LAST_REPORT_FILE, "utf8"));
      if (disk && Array.isArray(disk.apps)) lastReport = disk;
    } catch {
      // no cached file yet
    }
  }
  if (lastReport) {
    lastReport.appMode = mode;
    await persistLastReport(lastReport);
  }
  return mode;
}

export function getScanProgress() {
  return { ...scanProgress };
}

export async function readCachedReport() {
  let report = lastReport ? cloneJson(lastReport) : null;
  if (!report) {
    try {
      report = JSON.parse(await fs.readFile(LAST_REPORT_FILE, "utf8"));
      if (report && Array.isArray(report.apps)) lastReport = cloneJson(report);
    } catch {
      return null;
    }
  }
  if (!report || !Array.isArray(report.apps)) return null;
  try {
    ensureFindingIds(report.apps);
    const acks = await readAcks();
    for (const app of report.apps) {
      for (const finding of app.findings || []) {
        finding.acknowledged = Boolean(finding.id && acks[finding.id]);
      }
    }
    if (Array.isArray(report.thirdParty)) {
      for (const tp of report.thirdParty) {
        if (!tp.category) tp.category = inferThirdPartyCategory(tp);
      }
    }
    if (Array.isArray(report.deadlines)) {
      for (const d of report.deadlines) {
        if (!d.audience) d.audience = classifyDeadlineAudience(d.scope, d.title, d.detail);
      }
    }
    if (Array.isArray(report.changelog)) {
      for (const item of report.changelog) {
        if (!item.audience) item.audience = classifyChangelogAudience(item);
      }
    }
    if (Array.isArray(report.feed)) {
      for (const item of report.feed) {
        if (!item.audience && item.source === "Shopify Changelog") {
          item.audience = classifyChangelogAudience({ title: item.title, description: item.summary });
        }
      }
    }
    report.appMode = normalizeAppMode(report.appMode);
    report.acks = acks;
  } catch {
    // keep existing acks if read fails
  }
  return { ...report, cached: true };
}

async function persistLastReport(report) {
  lastReport = cloneJson(report);
  try {
    await fs.mkdir(path.dirname(LAST_REPORT_FILE), { recursive: true });
    await fs.writeFile(LAST_REPORT_FILE, JSON.stringify(report));
  } catch {
    // non-fatal
  }
}

export function normalizeScope(scope) {
  const value = String(scope || "all");
  return KNOWN_SCOPES.has(value) ? value : "all";
}

function isFullScope(scope) {
  return !scope || scope === "all" || scope === "dashboard";
}

function refreshSource(options, source) {
  if (!options.fresh) return false;
  const scope = normalizeScope(options.scope);
  if (isFullScope(scope)) return true;
  return PAGE_SOURCES[scope]?.has(source) || false;
}

function canReuse(options, source) {
  return Boolean(options.fresh) && !isFullScope(normalizeScope(options.scope)) && Boolean(lastSources) && !refreshSource(options, source);
}

function sourceOptions(options, source) {
  return { fresh: refreshSource(options, source) };
}

function cloneJson(value) {
  return structuredClone(value);
}

async function reuseOrLoad(options, source, loader, fallback) {
  if (canReuse(options, source) && lastSources[source] !== undefined) return cloneJson(lastSources[source]);
  try {
    return await loader();
  } catch {
    return fallback;
  }
}

function settled(promise) {
  return promise.then(
    (value) => ({ status: "fulfilled", value }),
    (reason) => ({ status: "rejected", reason })
  );
}

async function reuseOrSettled(options, source, loader) {
  if (canReuse(options, source) && lastSources[source]) return cloneJson(lastSources[source]);
  return settled(loader());
}

export async function buildReport(inventory, options = {}) {
  const scope = normalizeScope(options.scope);
  const targetApp = options.app ? String(options.app).trim() : null;
  const startedVersion = configVersion;
  const scoped = { ...options, scope, app: targetApp, startedVersion };
  scanProgress = {
    running: true,
    scope,
    stage: targetApp
      ? `Rescanning ${targetApp}…`
      : scope === "local"
        ? "Scanning local repos & lockfiles…"
        : scope === "platforms"
          ? "Checking platform statuses…"
          : "Discovering repos & checking npm / Node releases…",
    done: 0,
    total: scope === "local" || targetApp ? 1 : scope === "platforms" ? 2 : 13,
    startedAt: Date.now(),
  };
  try {
    return await buildReportInner(inventory, scope, scoped);
  } finally {
    scanProgress = { ...scanProgress, running: false };
  }
}

async function buildReportInner(inventory, scope, scoped) {
  const targetApp = scoped.app || null;
  const discovered = await discoverInventory(inventory);
  const [npmLatest, nodeCycles, securityDeadlines, changelogDeadlineItems] = await Promise.all([
    reuseOrLoad(scoped, "npmLatest", () => loadNpmLatest(WATCHED_PACKAGES, sourceOptions(scoped, "npmLatest")), {}),
    reuseOrLoad(scoped, "nodeCycles", () => loadNodeCycles(sourceOptions(scoped, "nodeCycles")), []),
    reuseOrLoad(scoped, "securityDeadlines", () => loadSecurityDeadlines(sourceOptions(scoped, "securityDeadlines")), []),
    reuseOrLoad(scoped, "changelogFeed", () => loadChangelogFeedItems(sourceOptions(scoped, "changelogFeed")), []),
  ]);
  const liveDeadlines = upcomingDeadlines([
    ...(securityDeadlines || []),
    ...(await loadChangelogDeadlines(changelogDeadlineItems)),
  ]);
  const scriptTagDeadline = liveDeadlines.find((item) => /script tags?/i.test(`${item.title} ${item.detail}`))?.date || null;
  const liveInventory = {
    ...discovered,
    patched: { ...(inventory.patched || {}), ...(npmLatest || {}) },
  };
  scanProgress.stage = targetApp ? `Rescanning ${targetApp}…` : "Scanning local repos & lockfiles…";
  let scannedApps;
  if (targetApp) {
    const match = (liveInventory.apps || []).find(
      (item) => item.name === targetApp || item.id === targetApp
    );
    const baseApps = lastSources?.apps
      ? cloneJson(lastSources.apps)
      : lastReport?.apps
        ? cloneJson(lastReport.apps)
        : null;
    if (match && baseApps) {
      const [freshApp] = await scanInventory({ ...liveInventory, apps: [match] }, { nodeCycles, scriptTagDeadline });
      const idx = baseApps.findIndex((item) => item.name === match.name || item.id === match.id);
      if (idx >= 0 && freshApp) baseApps[idx] = freshApp;
      else if (freshApp) baseApps.push(freshApp);
      scannedApps = baseApps;
    } else {
      scannedApps = await scanInventory(liveInventory, { nodeCycles, scriptTagDeadline });
    }
  } else {
    scannedApps =
      canReuse(scoped, "scan") && lastSources?.apps
        ? cloneJson(lastSources.apps)
        : await scanInventory(liveInventory, { nodeCycles, scriptTagDeadline });
  }
  const apps = cloneJson(scannedApps);
  if (scope === "local" || targetApp) {
    scanProgress.done = 1;
    scanProgress.stage = targetApp ? `${targetApp} rescanned · updating advisories…` : "Local repos scanned · merging cached feeds…";
  } else {
    scanProgress.stage = "Checking status pages, OSV, CISA & App Store feeds…";
  }
  const installedPackages = [];
  const directDeps = [];
  for (const app of apps) {
    for (const repo of app.repos) {
      for (const pkg of repo.packages) {
        if (pkg.locked) installedPackages.push({ name: pkg.name, version: pkg.locked });
      }
      for (const dep of repo.directDeps || []) {
        directDeps.push({ name: dep.name, version: dep.version });
      }
    }
  }

  const uniquePackages = [...new Set(installedPackages.map((pkg) => pkg.name))];
  const lockPackages = lockfilePackages(apps);
  const thirdPartySeed = inventory.thirdParty || [];
  const track = (label, promise) =>
    promise.finally(() => {
      if (scope !== "local") {
        scanProgress.done += 1;
        scanProgress.stage = `${scanProgress.done}/${scanProgress.total} feeds · ${label} done`;
      }
    });
  const selectedPlatforms = normalizeSelectedPlatforms(inventory);
  const loadPlatformsBundle = async () => {
    const opts = sourceOptions(scoped, "platforms");
    const evaluated = await Promise.all(
      selectedPlatforms.map(async (entry) => {
        try {
          const raw = await loadPlatformRaw(entry.id, opts);
          return evaluatePlatform(entry, raw);
        } catch (error) {
          return evaluatePlatform(entry, { error: error?.message || "Unavailable" });
        }
      })
    );
    return evaluated;
  };
  const [shopify, platformsResult, changelog, repoAdvisories, advisories, osv, depCves, securityNews, kev, nodeAdvisories, lockCves, listings, vendorNews] =
    await Promise.all([
      track("Shopify status", reuseOrSettled(scoped, "shopify", () => loadShopifyStatus(sourceOptions(scoped, "shopify")))),
      track("Platform statuses", reuseOrSettled(scoped, "platforms", loadPlatformsBundle)),
      track("Changelog", reuseOrSettled(scoped, "changelog", () => loadChangelog(sourceOptions(scoped, "changelog")))),
      track("Shopify advisories", reuseOrSettled(scoped, "repoAdvisories", () => loadShopifyRepoAdvisories(sourceOptions(scoped, "repoAdvisories")))),
      track("SDK advisories", reuseOrSettled(scoped, "packageAdvisories", () => loadPackageAdvisories(uniquePackages, sourceOptions(scoped, "packageAdvisories")))),
      track("OSV SDK", reuseOrSettled(scoped, "osv", () => loadOsvMatches(installedPackages, sourceOptions(scoped, "osv")))),
      track("OSV deps", reuseOrSettled(scoped, "depCves", () => loadDependencyCves(directDeps, sourceOptions(scoped, "depCves")))),
      track("Security news", reuseOrSettled(scoped, "securityNews", () => loadSecurityNews(sourceOptions(scoped, "securityNews")))),
      track("CISA KEV", reuseOrSettled(scoped, "kev", () => loadCisaKev(sourceOptions(scoped, "kev")))),
      track("Node advisories", reuseOrSettled(scoped, "nodeAdvisories", () => loadNodeAdvisories(sourceOptions(scoped, "nodeAdvisories")))),
      track("Lockfile CVEs", reuseOrSettled(scoped, "lockCves", () => loadDependencyCves(lockPackages, sourceOptions(scoped, "lockCves")))),
      track("App Store listings", reuseOrSettled(scoped, "listings", () => loadAppListings(thirdPartySeed, sourceOptions(scoped, "listings")))),
      track("Vendor news", reuseOrSettled(scoped, "vendorNews", () => loadVendorNews(thirdPartySeed, sourceOptions(scoped, "vendorNews")))),
    ]);

  const shopifyStatus = shopify.status === "fulfilled" ? shopify.value : { error: shopify.reason?.message };
  const evaluatedPlatforms = platformsResult.status === "fulfilled" ? platformsResult.value : [];
  const reuseStatusBars =
    canReuse(scoped, "shopify") && canReuse(scoped, "platforms") && lastSources?.withBars;
  const selectedShopifyComponents = normalizeShopifyComponents(inventory);
  const withBars = reuseStatusBars
    ? cloneJson(lastSources.withBars)
    : await attachAllStatusBars(shopifyStatus, evaluatedPlatforms, selectedShopifyComponents);

  const repoAdvisoryData = repoAdvisories.status === "fulfilled" ? repoAdvisories.value : [];
  const globalAdvisoryData = advisories.status === "fulfilled" ? advisories.value : [];
  const advisoryData = mergeAdvisories(repoAdvisoryData, globalAdvisoryData);
  const hits = matchAdvisoriesToInstalls(apps, advisoryData);
  const osvHits =
    osv.status === "fulfilled"
      ? osv.value.filter((entry) => entry.vulns.length)
      : [];

  const depCveData = depCves.status === "fulfilled" ? depCves.value : [];
  const depCveByKey = new Map(depCveData.map((entry) => [`${entry.name}@${entry.version}`, entry.vulns]));
  const cveSummaryMap = new Map();
  const sevRank = { critical: 0, high: 1, medium: 2, low: 3 };

  for (const app of apps) {
    for (const repo of app.repos) {
      const repoCves = [];
      for (const dep of repo.directDeps || []) {
        const vulns = depCveByKey.get(`${dep.name}@${dep.version}`);
        if (!vulns?.length) continue;
        for (const vuln of vulns) {
          if (!dependencyCveApplies(vuln, repo)) continue;
          repoCves.push({
            package: dep.name,
            installed: dep.version,
            dev: dep.dev,
            ...vuln,
          });
          const summaryKey = `${vuln.id}|${dep.name}`;
          if (!cveSummaryMap.has(summaryKey)) {
            cveSummaryMap.set(summaryKey, {
              ...vuln,
              package: dep.name,
              repos: [],
            });
          }
          const target = cveSummaryMap.get(summaryKey);
          const shopifyHostedShell = app.kind === "extension" && repo.shopifyApp;
          if (!shopifyHostedShell && !target.repos.some((r) => r.repo === repo.repo && r.app === app.name)) {
            target.repos.push({
              app: app.name,
              kind: app.kind || "remix",
              surface: repo.shopifyApp ? "shopify" : "server",
              repo: repo.repo,
              installed: dep.version,
              dev: dep.dev,
            });
          }
        }
      }
      repo.cves = repoCves.sort((a, b) => (sevRank[a.severity] ?? 9) - (sevRank[b.severity] ?? 9));

      const severeProd = repo.cves.filter((c) => !c.dev && (c.severity === "critical" || c.severity === "high"));
      if (severeProd.length) {
        const pm = packageManagerCommands(repo.lockfileType);
        const uniquePkgs = [...new Map(severeProd.map((c) => [c.package, c])).values()];
        const commands = uniquePkgs
          .filter((c) => c.fixed)
          .map((c) => pm.add(`${c.package}@^${c.fixed}`));
        const extension = app.kind === "extension";
        app.findings.push({
          severity: extension ? "low" : "high",
          title: `${repo.repo}: ${severeProd.length} dependency CVE${severeProd.length > 1 ? "s" : ""}`,
          detail: extension
            ? `${uniquePkgs
                .map((c) => `${c.package}@${c.installed} (${c.cve || c.id}${c.fixed ? `, fix ${c.fixed}` : ""})`)
                .join(", ")}. Low priority: these packages run in the Remix app shell. Shopify-hosted theme extensions do not use them.`
            : uniquePkgs
                .map((c) => `${c.package}@${c.installed} (${c.cve || c.id}${c.fixed ? `, fix ${c.fixed}` : ""})`)
                .join(", "),
          fix: {
            steps: extension
              ? [
                  "Leave this until you next change the embedded admin. Shopify-hosted theme extensions do not run these Node packages.",
                  `When you do, upgrade the affected direct dependencies listed below and regenerate ${pm.lockfile}.`,
                ]
              : [
                  `Upgrade the affected direct dependencies listed below and regenerate ${pm.lockfile}.`,
                  `Run ${pm.audit} after upgrading to confirm no high/critical advisories remain.`,
                ],
            command: commands.length ? commands : pm.auditFix,
          },
        });
      }
    }
  }

  const dependencyCves = [...cveSummaryMap.values()]
    .filter((cve) => cve.repos.length)
    .sort((a, b) => (sevRank[a.severity] ?? 9) - (sevRank[b.severity] ?? 9) || b.repos.length - a.repos.length);

  const catalog = buildLiveCatalog({
    osvMatches: lockCves.status === "fulfilled" ? lockCves.value : [],
    kev: kev.status === "fulfilled" ? kev.value : [],
    nodeAdvisories: nodeAdvisories.status === "fulfilled" ? nodeAdvisories.value : [],
  });
  const breaches = matchBreaches(apps, catalog);
  applyViteFixes(apps, breaches);
  for (const { app: appName, finding } of breachFindings(breaches)) {
    const app = apps.find((item) => item.name === appName);
    if (app) app.findings.push(finding);
  }

  const thirdParty = attachVendorIncidents(
    thirdPartySeed,
    [
      ...(vendorNews.status === "fulfilled" ? vendorNews.value : []),
      ...(securityNews.status === "fulfilled" ? securityNews.value : []),
    ],
    listings.status === "fulfilled" ? listings.value : []
  );
  const actNow = buildActNow(thirdParty);

  ensureFindingIds(apps);
  const acks = await readAcks();
  applyAcks(apps, acks);

  const apiDeadlineMap = new Map();
  for (const app of apps) {
    if (app.kind === "extension") continue;
    for (const repo of app.repos) {
      const av = repo.apiVersions;
      if (!av || (av.status !== "sunset" && av.status !== "soon")) continue;
      const key = `${av.oldest}|${av.sunsetDate}`;
      if (!apiDeadlineMap.has(key)) {
        apiDeadlineMap.set(key, { version: av.oldest, date: av.sunsetDate, status: av.status, repos: [] });
      }
      apiDeadlineMap.get(key).repos.push(repo.repo);
    }
  }
  const apiDeadlines = [...apiDeadlineMap.values()].map((item) => ({
    date: item.date,
    title: `Shopify API ${item.version} ${item.status === "sunset" ? "sunset" : "sunsets"}`,
    detail: `Used by ${item.repos.join(", ")}. Upgrade shopify.app.toml and server ApiVersion to a supported release.`,
    audience: "both",
    daysUntil: daysUntil(item.date),
  }));

  const deadlineSeen = new Set();
  const deadlines = [
    ...liveDeadlines.map((item) => ({
      ...item,
      audience: item.audience || classifyDeadlineAudience(item.scope, item.title, item.detail),
      daysUntil: daysUntil(item.date),
    })),
    ...apiDeadlines,
  ]
    .filter((item) => {
      const key = `${item.date}|${String(item.title || "").toLowerCase().slice(0, 32)}`;
      if (deadlineSeen.has(key)) return false;
      deadlineSeen.add(key);
      return true;
    })
    .sort((a, b) => a.daysUntil - b.daysUntil);

  const changelogItems =
    changelog.status === "fulfilled"
      ? changelog.value.map((item) => ({ ...item, audience: item.audience || classifyChangelogAudience(item) }))
      : [];
  const newsItems = securityNews.status === "fulfilled" ? securityNews.value : [];

  const feed = buildNewsFeed({
    breaches,
    thirdParty,
    advisories: repoAdvisoryData,
    changelog: changelogItems,
    news: newsItems,
  });

  const report = {
    generatedAt: new Date().toISOString(),
    store: inventory.store,
    appMode: normalizeAppMode(inventory.appMode),
    patched: liveInventory.patched,
    shopify: withBars.shopify,
    platforms: withBars.platforms,
    changelog: changelogItems,
    changelogError: changelog.status === "rejected" ? changelog.reason?.message : null,
    feed,
    feedError: securityNews.status === "rejected" ? securityNews.reason?.message : null,
    advisories: advisoryData,
    advisoryError:
      repoAdvisories.status === "rejected"
        ? repoAdvisories.reason?.message
        : advisories.status === "rejected"
          ? advisories.reason?.message
          : null,
    hits,
    osvHits,
    osvError: osv.status === "rejected" ? osv.reason?.message : null,
    dependencyCves,
    dependencyCveError: depCves.status === "rejected" ? depCves.reason?.message : null,
    breaches,
    apps,
    acks,
    actNow,
    deadlines,
    thirdParty,
    liveErrors: {
      kev: kev.status === "rejected" ? kev.reason?.message : null,
      listings: listings.status === "rejected" ? listings.reason?.message : null,
      vendorNews: vendorNews.status === "rejected" ? vendorNews.reason?.message : null,
      lockCves: lockCves.status === "rejected" ? lockCves.reason?.message : null,
    },
  };

  try {
    report.history = await recordSnapshot(report);
  } catch {
    report.history = { snapshots: [], sinceFirst: null, sincePrev: null };
  }

  try {
    report.newIssues = await queueIssueDelta(report, {
      fresh: Boolean(scoped.fresh) && isFullScope(scope),
    });
  } catch {
    report.newIssues = {};
  }

  if (scoped.startedVersion === configVersion) {
    lastSources = {
      npmLatest,
      nodeCycles,
      securityDeadlines,
      changelogFeed: changelogDeadlineItems,
      apps: cloneJson(scannedApps),
      shopify,
      platforms: platformsResult,
      changelog,
      repoAdvisories,
      packageAdvisories: advisories,
      osv,
      depCves,
      securityNews,
      kev,
      nodeAdvisories,
      lockCves,
      listings,
      vendorNews,
      withBars,
    };

    await persistLastReport(report);
  }
  return report;
}
