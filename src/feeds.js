import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { satisfiesRange, compareVersions, parseVersion } from "./semver.js";
import { advisoryApplies } from "./advisories.js";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const CACHE_DIR = path.join(ROOT, "..", ".cache");
const CACHE_MS = 10 * 60 * 1000;

async function ensureCache() {
  await fs.mkdir(CACHE_DIR, { recursive: true });
}

function cacheName(name) {
  return name.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 120);
}

export async function cached(name, loader, options = {}) {
  await ensureCache();
  const file = path.join(CACHE_DIR, `${cacheName(name)}.json`);
  const ttl = options.ttl || CACHE_MS;
  if (!options.fresh) {
    try {
      const raw = JSON.parse(await fs.readFile(file, "utf8"));
      if (Date.now() - raw.savedAt < ttl) return raw.data;
    } catch {
      // miss
    }
  }
  const data = await loader();
  await fs.writeFile(file, JSON.stringify({ savedAt: Date.now(), data }, null, 2));
  return data;
}

export async function fetchJson(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: {
      Accept: "application/json",
      "User-Agent": "shopify-guard",
      ...(options.headers || {}),
    },
  });
  if (!response.ok) {
    throw new Error(`${url} -> ${response.status}`);
  }
  return response.json();
}

export async function fetchText(url) {
  const response = await fetch(url, {
    headers: { "User-Agent": "shopify-guard" },
    signal: AbortSignal.timeout(9000),
  });
  if (!response.ok) {
    throw new Error(`${url} -> ${response.status}`);
  }
  return response.text();
}

export function decodeXml(value) {
  return String(value || "")
    .replace(/<!\[CDATA\[|\]\]>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;|&apos;/gi, "'")
    .replace(/&amp;/g, "&")
    .trim();
}

export function parseRss(xml, limit = 40) {
  const items = [];
  const chunks = xml.split(/<item[\s>]/i).slice(1);
  for (const chunk of chunks.slice(0, limit)) {
    const title = decodeXml(chunk.match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/i)?.[1]);
    const link = decodeXml(chunk.match(/<link>([\s\S]*?)<\/link>/i)?.[1]);
    const date = decodeXml(chunk.match(/<pubDate>([\s\S]*?)<\/pubDate>/i)?.[1]);
    const categories = [...chunk.matchAll(/<category>([\s\S]*?)<\/category>/gi)].map((m) =>
      decodeXml(m[1])
    );
    const description = decodeXml(
      chunk.match(/<description>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/description>/i)?.[1]
    )
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 280);
    if (!title) continue;
    items.push({ title, link, date, categories, description });
  }
  return items;
}

function interestingChangelog(item) {
  const hay = `${item.title} ${item.categories.join(" ")} ${item.description || ""}`.toLowerCase();
  return (
    hay.includes("security") ||
    hay.includes("action required") ||
    hay.includes("breaking") ||
    hay.includes("deadline") ||
    hay.includes("allowlist") ||
    hay.includes("token")
  );
}

export function normalizeAppMode(value) {
  const text = String(value || "").trim().toLowerCase();
  if (text === "public" || text === "both" || text === "custom") return text;
  return "custom";
}

export function classifyChangelogAudience(item) {
  const hay = `${item?.title || ""} ${(item?.categories || []).join(" ")} ${item?.description || ""}`.toLowerCase();
  const mentionsAll = /\b(all apps|all public and custom|custom and public apps|public and custom apps)\b/.test(hay);
  const mentionsCustom =
    /\b(custom apps?|custom distribution|merchant-created|admin-created custom|merchant organization custom|custom storefront apps?)\b/.test(
      hay
    );
  const mentionsPublic =
    /\b(public apps?|shopify app store|app store submission|app store review|app store listing|delisted from the shopify app store|built for shopify)\b/.test(
      hay
    );
  if (mentionsAll || (mentionsCustom && mentionsPublic)) return "both";
  if (mentionsPublic) return "public";
  if (mentionsCustom) return "custom";
  return "both";
}

export function isPublicAppOnlyChangelog(item) {
  return classifyChangelogAudience(item) === "public";
}

const HOUR_MS = 60 * 60 * 1000;
const HISTORY_FILE = path.join(CACHE_DIR, "status-history.json");

export function worseKind(left, right) {
  const rank = { ok: 0, medium: 1, high: 2 };
  return (rank[right] || 0) > (rank[left] || 0) ? right : left;
}

export function impactKind(value) {
  const text = String(value || "").toLowerCase();
  if (!text || text === "unknown") return "medium";
  if (["none", "operational", "green", "ok", "resolved", "up"].includes(text)) return "ok";
  if (["minor", "degraded_performance", "degradedperformance", "partial_outage", "partialoutage", "yellow", "maintenance", "under_maintenance", "undermaintenance"].includes(text)) return "medium";
  return "high";
}

export function hourBars(windows, currentKind, snapshots, field) {
  const now = Date.now();
  const bars = [];
  for (let index = 23; index >= 0; index -= 1) {
    const hourStart = now - index * HOUR_MS;
    const hourEnd = hourStart + HOUR_MS;
    let kind = "ok";
    for (const window of windows) {
      if (window.start < hourEnd && window.end > hourStart) kind = worseKind(kind, window.kind);
    }
    for (const snapshot of snapshots) {
      if (snapshot.at >= hourStart && snapshot.at < hourEnd) kind = worseKind(kind, snapshot[field] || "ok");
    }
    if (index === 0) kind = worseKind(kind, currentKind);
    bars.push({ at: new Date(hourStart).toISOString(), kind });
  }
  return bars;
}

async function readStatusHistory() {
  await ensureCache();
  try {
    const raw = JSON.parse(await fs.readFile(HISTORY_FILE, "utf8"));
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

export async function writeStatusHistory(entry) {
  const cutoff = Date.now() - 48 * HOUR_MS;
  const history = (await readStatusHistory()).filter((item) => item.at >= cutoff);
  history.push(entry);
  await fs.writeFile(HISTORY_FILE, JSON.stringify(history));
  return history;
}

export function incidentWindows(incidents, componentName) {
  return incidents
    .filter((incident) => {
      const names = incident.components || [];
      return !componentName || !names.length || names.includes(componentName);
    })
    .map((incident) => {
      const start = new Date(incident.startedAt).getTime();
      let end = new Date(incident.resolvedAt || Date.now()).getTime();
      if (Number.isFinite(start) && Number.isFinite(end) && end < start) end = start;
      return {
        start,
        end,
        kind: impactKind(incident.impact),
      };
    })
    .filter((window) => Number.isFinite(window.start) && Number.isFinite(window.end));
}

function shopifyComponent(components, name) {
  const match = (components || []).find((item) => item.name === name);
  return { name, status: match?.status || "unknown" };
}

export async function loadShopifyStatus(options) {
  return cached("shopify-status-v3", async () => {
    const [summary, incidentFeed] = await Promise.all([
      fetchJson("https://www.shopifystatus.com/api/v2/summary.json"),
      fetchJson("https://www.shopifystatus.com/api/v2/incidents.json").catch(() => ({ incidents: [] })),
    ]);
    const indicator = summary.status?.indicator || "unknown";
    const components = (summary.components || [])
      .filter((c) => !c.group)
      .map((c) => ({ name: c.name, status: c.status }));
    const incidents = (incidentFeed.incidents || summary.incidents || []).map((incident) => ({
      name: incident.name,
      status: incident.status,
      impact: incident.impact,
      startedAt: incident.started_at || incident.created_at,
      resolvedAt: incident.resolved_at,
      updatedAt: incident.updated_at,
      url: incident.shortlink,
      components: (incident.components || []).map((component) => component.name),
    }));
    return {
      indicator,
      description: summary.status?.description || "Unknown",
      components,
      api: shopifyComponent(components, "API & Mobile"),
      admin: shopifyComponent(components, "Admin"),
      incidents: incidents.slice(0, 8),
      windows: incidentWindows(incidents),
      windowsApi: incidentWindows(incidents, "API & Mobile"),
      windowsAdmin: incidentWindows(incidents, "Admin"),
    };
  }, options);
}

export async function loadHerokuStatus(options) {
  return cached("heroku-status-v2", async () => {
    const since = new Date(Date.now() - 48 * HOUR_MS).toISOString().slice(0, 10);
    const [current, incidentFeed] = await Promise.all([
      fetchJson("https://status.heroku.com/api/v4/current-status"),
      fetchJson(`https://status.heroku.com/api/v4/incidents?since=${since}&per_page=50`).catch(() => []),
    ]);
    const systems = current.status || [];
    const incidents = (Array.isArray(incidentFeed) ? incidentFeed : current.incidents || []).map((incident) => {
      const lastUpdate = (incident.updates || [])[0];
      const appsStatus = (incident.systems || []).find((item) => item.name === "Apps")?.status;
      const kind = appsStatus && appsStatus !== "green" ? impactKind(appsStatus) : "medium";
      return {
        name: incident.title || incident.name,
        status: incident.state || incident.status,
        startedAt: incident.created_at,
        resolvedAt:
          incident.resolved_at || (incident.state === "resolved" ? lastUpdate?.created_at || incident.updated_at : null),
        kind,
      };
    });
    const windows = incidents
      .map((incident) => ({
        start: new Date(incident.startedAt).getTime(),
        end: new Date(incident.resolvedAt || Date.now()).getTime(),
        kind: incident.kind,
      }))
      .filter((window) => Number.isFinite(window.start) && Number.isFinite(window.end));
    return {
      systems,
      incidents: (current.incidents || []).length
        ? current.incidents
        : incidents.filter((item) => item.status !== "resolved"),
      windows,
    };
  }, options);
}

const REGION_COMPONENT = /^(af|ap|ca|eu|me|sa|us)-[a-z]+-\d$/i;

function namedStatusComponents(components) {
  return (components || [])
    .filter((item) => item?.name && !REGION_COMPONENT.test(item.name))
    .map((item) => ({ name: item.name, status: item.status || "unknown" }));
}

export async function loadSupabaseStatus(options) {
  return cached("supabase-status-v1", async () => {
    const [summary, incidentFeed] = await Promise.all([
      fetchJson("https://status.supabase.com/api/v2/summary.json", { signal: AbortSignal.timeout(9000) }),
      fetchJson("https://status.supabase.com/api/v2/incidents.json", { signal: AbortSignal.timeout(9000) }).catch(() => ({
        incidents: [],
      })),
    ]);
    const indicator = summary.status?.indicator || "unknown";
    const components = namedStatusComponents(summary.components);
    const incidents = (incidentFeed.incidents || summary.incidents || []).map((incident) => ({
      name: incident.name,
      status: incident.status,
      impact: incident.impact,
      startedAt: incident.started_at || incident.created_at,
      resolvedAt: incident.resolved_at,
      updatedAt: incident.updated_at,
      url: incident.shortlink,
      components: (incident.components || []).map((component) => component.name),
    }));
    return {
      indicator,
      description: summary.status?.description || "Unknown",
      components,
      incidents: incidents.slice(0, 8),
      openIncidents: (summary.incidents || []).length,
      windows: incidentWindows(incidents),
    };
  }, options);
}

export async function attachStatusBars(shopify, heroku, supabase = {}) {
  const apiKind = impactKind(shopify.api?.status || shopify.indicator);
  const adminKind = impactKind(shopify.admin?.status || shopify.indicator);
  const shopifyKind = worseKind(apiKind, adminKind);
  const herokuApps = (heroku.systems || []).find((item) => item.system === "Apps");
  const herokuKind = impactKind(herokuApps?.status);
  const supabaseKind = impactKind(supabase.indicator);
  const history = await writeStatusHistory({
    at: Date.now(),
    shopify: shopifyKind,
    shopifyApi: apiKind,
    shopifyAdmin: adminKind,
    heroku: herokuKind,
    supabase: supabaseKind,
  });
  return {
    shopify: {
      ...shopify,
      bars: hourBars(shopify.windows || [], shopifyKind, history, "shopify"),
      api: {
        ...(shopify.api || { name: "API & Mobile", status: "unknown" }),
        bars: hourBars(shopify.windowsApi || [], apiKind, history, "shopifyApi"),
      },
      admin: {
        ...(shopify.admin || { name: "Admin", status: "unknown" }),
        bars: hourBars(shopify.windowsAdmin || [], adminKind, history, "shopifyAdmin"),
      },
    },
    heroku: { ...heroku, bars: hourBars(heroku.windows || [], herokuKind, history, "heroku") },
    supabase: { ...supabase, bars: hourBars(supabase.windows || [], supabaseKind, history, "supabase") },
  };
}

function parseAtom(xml) {
  const items = [];
  const chunks = xml.split(/<entry[\s>]/i).slice(1);
  for (const chunk of chunks.slice(0, 30)) {
    const title = decodeXml(chunk.match(/<title[^>]*>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/i)?.[1]);
    const link = decodeXml(
      chunk.match(/<link[^>]*rel=["']alternate["'][^>]*href=["']([^"']+)["']/i)?.[1] ||
        chunk.match(/<link[^>]*href=["']([^"']+)["']/i)?.[1]
    );
    const date = decodeXml(
      chunk.match(/<published>([\s\S]*?)<\/published>/i)?.[1] ||
        chunk.match(/<updated>([\s\S]*?)<\/updated>/i)?.[1]
    );
    const summary = decodeXml(
      chunk.match(/<summary[^>]*>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/summary>/i)?.[1] ||
        chunk.match(/<content[^>]*>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/content>/i)?.[1]
    )
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 260);
    if (!title) continue;
    items.push({ title, link, date, categories: [], description: summary });
  }
  return items;
}

function isoDate(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

const NEWS_RE =
  /\b(shopify|vite|node\.?js|npm|remix|react[\s-]?router|hydrogen|heroku|yotpo|klaviyo|gorgias|swym|wishlist\s+plus|avada|metrilo|checkout\s+hijack|card\s+skimmer|e-?commerce|supply[\s-]chain|malicious\s+package|javascript\s+package)\b/i;

function isRelevantNews(item, alwaysKeep = false) {
  if (alwaysKeep) return true;
  const hay = `${item.title} ${(item.categories || []).join(" ")} ${item.description || ""}`;
  return NEWS_RE.test(hay);
}

export async function loadSecurityNews(options) {
  return cached("security-news-v2", async () => {
    const sources = [
      {
        name: "Node.js Security",
        url: "https://nodejs.org/en/feed/vulnerability.xml",
        format: "rss",
        category: "runtime",
        alwaysKeep: true,
        limit: 6,
      },
      {
        name: "Sansec",
        url: "https://sansec.io/atom.xml",
        format: "atom",
        category: "news",
        alwaysKeep: false,
        limit: 6,
      },
      {
        name: "The Hacker News",
        url: "https://feeds.feedburner.com/TheHackersNews",
        format: "rss",
        category: "news",
        alwaysKeep: false,
        limit: 6,
      },
      {
        name: "BleepingComputer",
        url: "https://www.bleepingcomputer.com/feed/",
        format: "rss",
        category: "news",
        alwaysKeep: false,
        limit: 6,
      },
    ];

    const settled = await Promise.allSettled(
      sources.map(async (src) => {
        const xml = await fetchText(src.url);
        const parsed = src.format === "atom" ? parseAtom(xml) : parseRss(xml);
        return parsed
          .filter((item) => isRelevantNews(item, src.alwaysKeep))
          .slice(0, src.limit)
          .map((item) => ({
            id: `${src.name}:${item.link || item.title}`,
            date: isoDate(item.date),
            title: item.title,
            summary: item.description || "",
            url: item.link || "",
            source: src.name,
            category: src.category,
            severity: /critical|exploited|breach|malware|skimmer|hijack|rce/i.test(
              `${item.title} ${item.description || ""}`
            )
              ? "high"
              : "medium",
          }));
      })
    );

    return settled
      .filter((res) => res.status === "fulfilled")
      .flatMap((res) => res.value)
      .filter((item) => item.date);
  }, options);
}

export async function loadChangelog(options) {
  return cached("shopify-changelog-v2", async () => {
    const xml = await fetchText("https://shopify.dev/changelog/feed.xml");
    return parseRss(xml, 60)
      .filter((item) => interestingChangelog(item))
      .map((item) => ({ ...item, audience: classifyChangelogAudience(item) }))
      .slice(0, 30);
  }, options);
}

async function githubAdvisories(packageName) {
  const url = new URL("https://api.github.com/advisories");
  url.searchParams.set("ecosystem", "npm");
  url.searchParams.set("affects", packageName);
  url.searchParams.set("per_page", "30");
  return fetchJson(url, {
    headers: {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });
}

function normalizeAdvisory(advisory, source) {
  return {
    package: advisory.package || null,
    id: advisory.ghsa_id || advisory.id,
    cve: advisory.cve_id || advisory.cve || null,
    severity: advisory.severity,
    summary: advisory.summary,
    url: advisory.html_url || advisory.url,
    publishedAt: advisory.published_at || advisory.publishedAt,
    source,
    vulnerabilities: (advisory.vulnerabilities || [])
      .map((vuln) => ({
        package: vuln.package?.name || vuln.package || advisory.package || null,
        range: vuln.vulnerable_version_range || vuln.range,
        patched:
          vuln.patched_versions ||
          vuln.first_patched_version?.identifier ||
          vuln.first_patched_version ||
          vuln.patched ||
          null,
      }))
      .filter((vuln) => vuln.package),
  };
}

export async function loadShopifyRepoAdvisories(options) {
  return cached("shopify-app-js-advisories", async () => {
    const advisories = await fetchJson(
      "https://api.github.com/repos/Shopify/shopify-app-js/security-advisories",
      {
        headers: {
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
        },
      }
    );
    return (Array.isArray(advisories) ? advisories : []).map((advisory) =>
      normalizeAdvisory(advisory, "shopify-app-js")
    );
  }, options);
}

export async function loadPackageAdvisories(packageNames, options) {
  const unique = [...new Set(packageNames)];
  return cached(`ghsa-${unique.slice().sort().join("_")}`, async () => {
    const results = [];
    for (const name of unique) {
      try {
        const advisories = await githubAdvisories(name);
        for (const advisory of advisories) {
          results.push({
            ...normalizeAdvisory(advisory, "github-advisory-db"),
            package: name,
            vulnerabilities: (advisory.vulnerabilities || [])
              .filter((v) => v.package?.name === name)
              .map((v) => ({
                package: name,
                range: v.vulnerable_version_range,
                patched:
                  v.first_patched_version?.identifier ||
                  v.first_patched_version ||
                  v.patched_versions ||
                  null,
              })),
          });
        }
      } catch (error) {
        results.push({
          package: name,
          error: error.message,
        });
      }
    }
    return results;
  }, options);
}

function normalizeOsvSeverity(vuln) {
  const raw = String(vuln?.database_specific?.severity || "").toLowerCase();
  if (raw === "critical") return "critical";
  if (raw === "high") return "high";
  if (raw === "moderate" || raw === "medium") return "medium";
  if (raw === "low") return "low";
  const scoreEntry = (vuln?.severity || []).find((entry) => entry?.score);
  const num = Number(String(scoreEntry?.score || "").match(/^\d+(\.\d+)?/)?.[0]);
  if (Number.isFinite(num)) {
    if (num >= 9) return "critical";
    if (num >= 7) return "high";
    if (num >= 4) return "medium";
    return "low";
  }
  return "medium";
}

function osvFixedVersion(vuln, packageName, installedVersion) {
  const candidates = [];
  for (const affected of vuln?.affected || []) {
    if (affected?.package?.name && affected.package.name !== packageName) continue;
    for (const range of affected?.ranges || []) {
      let introduced = null;
      let fixed = null;
      for (const event of range?.events || []) {
        if (event?.introduced) introduced = event.introduced;
        if (event?.fixed) fixed = event.fixed;
      }
      if (fixed) candidates.push({ introduced, fixed });
    }
  }
  if (!candidates.length) return null;

  const installed = parseVersion(installedVersion);
  if (installed) {
    const matching = candidates.find((item) => {
      const fixed = parseVersion(item.fixed);
      if (!fixed) return false;
      const introduced = item.introduced && item.introduced !== "0" ? parseVersion(item.introduced) : null;
      const afterIntro = !introduced || compareVersions(installed, introduced) >= 0;
      return afterIntro && compareVersions(installed, fixed) < 0;
    });
    if (matching) return matching.fixed;

    const sameMajor = candidates
      .filter((item) => parseVersion(item.fixed)?.major === installed.major)
      .sort((left, right) => compareVersions(left.fixed, right.fixed))[0];
    if (sameMajor) return sameMajor.fixed;
  }

  return candidates.sort((left, right) => compareVersions(left.fixed, right.fixed))[0].fixed;
}

async function fetchOsvVulnDetail(id) {
  await ensureCache();
  const file = path.join(CACHE_DIR, `osv-vuln-${cacheName(id)}.json`);
  try {
    const raw = JSON.parse(await fs.readFile(file, "utf8"));
    if (Date.now() - raw.savedAt < 24 * 60 * 60 * 1000) return raw.data;
  } catch {
    // miss
  }
  try {
    const data = await fetchJson(`https://api.osv.dev/v1/vulns/${encodeURIComponent(id)}`, {
      signal: AbortSignal.timeout(8000),
    });
    await fs.writeFile(file, JSON.stringify({ savedAt: Date.now(), data }));
    return data;
  } catch {
    return { id };
  }
}

export async function loadDependencyCves(packages, options = {}) {
  const uniqueMap = new Map();
  for (const pkg of packages || []) {
    if (!pkg?.name || !pkg?.version) continue;
    uniqueMap.set(`${pkg.name}@${pkg.version}`, { name: pkg.name, version: pkg.version });
  }
  const unique = [...uniqueMap.values()].sort((a, b) =>
    `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`)
  );
  if (!unique.length) return [];

  const hash = crypto
    .createHash("sha1")
    .update(unique.map((p) => `${p.name}@${p.version}`).join("\n"))
    .digest("hex")
    .slice(0, 16);

  return cached(
    `osv-deps-v2-${hash}`,
    async () => {
      const rawMatches = [];
      for (let i = 0; i < unique.length; i += 100) {
        const chunk = unique.slice(i, i + 100);
        const result = await fetchJson("https://api.osv.dev/v1/querybatch", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            queries: chunk.map((pkg) => ({
              package: { name: pkg.name, ecosystem: "npm" },
              version: pkg.version,
            })),
          }),
          signal: AbortSignal.timeout(12000),
        });
        for (let j = 0; j < chunk.length; j += 1) {
          const vulns = result?.results?.[j]?.vulns || [];
          if (vulns.length) {
            rawMatches.push({ pkg: chunk[j], vulnIds: vulns.map((v) => v.id).filter(Boolean) });
          }
        }
      }

      const allIds = [...new Set(rawMatches.flatMap((entry) => entry.vulnIds))];
      const detailMap = new Map();
      for (let i = 0; i < allIds.length; i += 8) {
        const batch = allIds.slice(i, i + 8);
        const resolved = await Promise.all(batch.map((id) => fetchOsvVulnDetail(id)));
        batch.forEach((id, idx) => detailMap.set(id, resolved[idx]));
      }

      const rank = { critical: 0, high: 1, medium: 2, low: 3 };
      return rawMatches.map(({ pkg, vulnIds }) => {
        const vulns = vulnIds
          .map((id) => {
            const detail = detailMap.get(id) || { id };
            const cve = (detail.aliases || []).find((alias) => /^CVE-/i.test(alias)) || null;
            const summary =
              detail.summary ||
              String(detail.details || "")
                .split(/\r?\n/)
                .find((line) => line.trim()) ||
              id;
            const url =
              (detail.references || []).find((ref) => ref?.type === "ADVISORY")?.url ||
              `https://osv.dev/vulnerability/${encodeURIComponent(id)}`;
            return {
              id,
              cve,
              aliases: detail.aliases || [],
              severity: normalizeOsvSeverity(detail),
              summary: summary.slice(0, 180),
              fixed: osvFixedVersion(detail, pkg.name, pkg.version),
              publishedAt: detail.published || detail.modified || null,
              url,
            };
          })
          .sort((a, b) => (rank[a.severity] ?? 9) - (rank[b.severity] ?? 9));
        return { name: pkg.name, version: pkg.version, vulns };
      });
    },
    options
  );
}

export async function loadOsvMatches(packages, options) {
  if (!packages.length) return [];
  return cached(
    `osv-${packages.map((p) => `${p.name}@${p.version}`).sort().join("_")}`,
    async () => {
      const body = {
        queries: packages.map((pkg) => ({
          package: { name: pkg.name, ecosystem: "npm" },
          version: pkg.version,
        })),
      };
      const result = await fetchJson("https://api.osv.dev/v1/querybatch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return (result.results || []).map((entry, index) => ({
        package: packages[index],
        vulns: (entry.vulns || []).map((vuln) => ({
          id: vuln.id,
          summary: vuln.summary,
          modified: vuln.modified,
        })),
      }));
    },
    options
  );
}

export function mergeAdvisories(...groups) {
  const merged = [];
  const seen = new Set();
  for (const group of groups) {
    for (const advisory of group || []) {
      if (!advisory || advisory.error || !advisory.id) continue;
      const key = advisory.id;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(advisory);
    }
  }
  return merged;
}

export function matchAdvisoriesToInstalls(apps, advisories) {
  const hits = [];
  const seen = new Set();
  for (const app of apps) {
    for (const repo of app.repos) {
      for (const pkg of repo.packages) {
        if (!pkg.locked) continue;
        for (const advisory of advisories) {
          if (advisory.error) continue;
          const matched = (advisory.vulnerabilities || []).some((vuln) => {
            if (vuln.package && vuln.package !== pkg.name) return false;
            if (vuln.range) return satisfiesRange(pkg.locked, vuln.range);
            if (vuln.patched && compareVersions(pkg.locked, vuln.patched) < 0) return true;
            return false;
          });
          if (!matched) continue;
          if (!advisoryApplies(advisory, app, repo)) continue;
          const key = `${app.id}|${repo.repo}|${pkg.name}|${advisory.id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          hits.push({
            app: app.name,
            kind: app.kind || "remix",
            surface: repo.shopifyApp ? "shopify" : "server",
            repo: repo.repo,
            package: pkg.name,
            installed: pkg.locked,
            advisory,
          });
        }
      }
    }
  }
  return hits;
}
