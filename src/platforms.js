import {
  cached,
  fetchJson,
  hourBars,
  impactKind,
  incidentWindows,
  loadHerokuStatus,
  loadShopifyStatus,
  worseKind,
  writeStatusHistory,
} from "./feeds.js";

const FETCH_TIMEOUT_MS = 9000;
const AWS_REGION_RE = /^(af|ap|ca|eu|me|sa|us)-[a-z]+-\d$/i;
const FLY_REGION_RE = /^[A-Z]{3}\s*-\s*.+/;
const VERCEL_REGION_RE = /^[A-Z]{3}\d\s*-\s*.+/;
const DO_REGION_RE = /^[A-Z]{3}\d$/;
const RAILWAY_REGION_RE = /^(US West|US East|EU West|Southeast Asia)\b/i;

export const PLATFORM_CATALOG = [
  {
    id: "fly",
    name: "Fly.io",
    sublabel: "machines",
    category: "Hosting",
    description: "Shopify-recommended global app VMs",
    statusUrl: "https://status.flyio.net",
    summaryUrl: "https://status.flyio.net/api/v2/summary.json",
    incidentsUrl: "https://status.flyio.net/api/v2/incidents.json",
    provider: "statuspage",
    regionMode: "fly",
    supportsRegions: true,
  },
  {
    id: "render",
    name: "Render",
    sublabel: "services",
    category: "Hosting",
    description: "Shopify-recommended managed web services & Postgres",
    statusUrl: "https://status.render.com",
    summaryUrl: "https://status.render.com/api/v2/summary.json",
    incidentsUrl: "https://status.render.com/api/v2/incidents.json",
    provider: "statuspage",
    regionMode: "groups",
    supportsRegions: true,
  },
  {
    id: "vercel",
    name: "Vercel",
    sublabel: "edge",
    category: "Hosting",
    description: "Shopify-recommended React Router & storefront hosting",
    statusUrl: "https://www.vercel-status.com",
    summaryUrl: "https://www.vercel-status.com/api/v2/summary.json",
    incidentsUrl: "https://www.vercel-status.com/api/v2/incidents.json",
    provider: "statuspage",
    regionMode: "vercel",
    supportsRegions: true,
  },
  {
    id: "railway",
    name: "Railway",
    sublabel: "deploy",
    category: "Hosting",
    description: "Managed Node services & databases",
    statusUrl: "https://status.railway.com",
    summaryUrl: "https://railway.instatus.com/summary.json",
    componentsUrl: "https://railway.instatus.com/v2/components.json",
    provider: "instatus",
    regionMode: "railway",
    supportsRegions: true,
  },
  {
    id: "heroku",
    name: "Heroku",
    sublabel: "apps",
    category: "Hosting",
    description: "Dynos, Postgres & Redis hosting",
    statusUrl: "https://status.heroku.com",
    provider: "heroku",
    regionMode: "none",
    supportsRegions: false,
  },
  {
    id: "supabase",
    name: "Supabase",
    sublabel: "status",
    category: "Database",
    description: "Managed Postgres, auth & session storage",
    statusUrl: "https://status.supabase.com",
    summaryUrl: "https://status.supabase.com/api/v2/summary.json",
    incidentsUrl: "https://status.supabase.com/api/v2/incidents.json",
    provider: "statuspage",
    regionMode: "aws",
    supportsRegions: true,
  },
  {
    id: "cloudflare",
    name: "Cloudflare",
    sublabel: "network",
    category: "Edge",
    description: "DNS, Workers, tunnels & edge proxy",
    statusUrl: "https://www.cloudflarestatus.com",
    summaryUrl: "https://www.cloudflarestatus.com/api/v2/summary.json",
    incidentsUrl: "https://www.cloudflarestatus.com/api/v2/incidents.json",
    provider: "statuspage",
    regionMode: "cloudflare",
    supportsRegions: true,
  },
  {
    id: "digitalocean",
    name: "DigitalOcean",
    sublabel: "cloud",
    category: "Hosting",
    description: "App Platform, Droplets & Managed Databases",
    statusUrl: "https://status.digitalocean.com",
    summaryUrl: "https://status.digitalocean.com/api/v2/summary.json",
    incidentsUrl: "https://status.digitalocean.com/api/v2/incidents.json",
    provider: "statuspage",
    regionMode: "do",
    supportsRegions: true,
  },
];

export const PLATFORM_BY_ID = new Map(PLATFORM_CATALOG.map((item) => [item.id, item]));

export const DEFAULT_PLATFORMS = [
  { id: "heroku", region: "" },
  { id: "supabase", region: "" },
];

export const DEFAULT_SHOPIFY_COMPONENTS = ["API & Mobile", "Admin"];

const SHOPIFY_SUBLABELS = {
  "API & Mobile": "api",
  Admin: "admin",
  Checkout: "checkout",
  Storefront: "storefront",
  "Reports and Dashboards": "reports",
  "Third party services": "3p services",
  Support: "support",
  "Point of Sale": "pos",
  Oxygen: "oxygen",
};

export function shopifyComponentSublabel(name) {
  return SHOPIFY_SUBLABELS[name] || String(name || "").toLowerCase();
}

export function normalizeShopifyComponents(inventory) {
  const raw = Array.isArray(inventory?.shopifyComponents)
    ? inventory.shopifyComponents
    : DEFAULT_SHOPIFY_COMPONENTS;
  const seen = new Set();
  const list = [];
  for (const item of raw) {
    const name = String(item || "").trim();
    const key = name.toLowerCase();
    if (!name || seen.has(key)) continue;
    seen.add(key);
    list.push(name);
  }
  return list;
}

export function normalizeSelectedPlatforms(inventory) {
  const raw = Array.isArray(inventory?.platforms) ? inventory.platforms : DEFAULT_PLATFORMS;
  const seen = new Set();
  const list = [];
  for (const entry of raw) {
    const id = String(typeof entry === "string" ? entry : entry?.id || "").trim().toLowerCase();
    const spec = PLATFORM_BY_ID.get(id);
    if (!spec || seen.has(id)) continue;
    seen.add(id);
    const region = spec.supportsRegions && typeof entry === "object" && entry?.region ? String(entry.region).trim() : "";
    list.push({ id, region });
  }
  return list;
}

function normalizeRailwayRegionName(name) {
  return String(name || "")
    .replace(/\bSIngapore\b/g, "Singapore")
    .trim();
}

function formatStatusLabel(status, fallback = "Operational") {
  const text = String(status || "").trim();
  if (!text || text.toLowerCase() === "unknown") return "Unavailable";
  const low = text.toLowerCase();
  if (low === "none" || low === "operational" || low === "up" || low === "green") return fallback;
  return text
    .replace(/_/g, " ")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .replace(/^\w/, (c) => c.toUpperCase());
}

async function loadStatuspagePlatform(spec, options) {
  return cached(`platform-status-v1-${spec.id}`, async () => {
    const [summary, incidentFeed] = await Promise.all([
      fetchJson(spec.summaryUrl, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }),
      spec.incidentsUrl
        ? fetchJson(spec.incidentsUrl, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }).catch(() => ({ incidents: [] }))
        : Promise.resolve({ incidents: [] }),
    ]);
    const rawComponents = Array.isArray(summary.components) ? summary.components : [];
    const groups = rawComponents
      .filter((c) => c?.group)
      .map((c) => ({ id: c.id, name: c.name, status: c.status || "unknown" }));
    const components = rawComponents
      .filter((c) => c && !c.group && c.name)
      .map((c) => ({ id: c.id, name: c.name, status: c.status || "unknown", groupId: c.group_id || null }));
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
    const openIncidents = (summary.incidents || []).filter(
      (i) => !["resolved", "postmortem", "completed"].includes(String(i.status || "").toLowerCase())
    ).length;
    return {
      indicator: summary.status?.indicator || "unknown",
      description: summary.status?.description || "Unknown",
      groups,
      components,
      incidents: incidents.slice(0, 12),
      openIncidents,
    };
  }, options);
}

async function loadInstatusPlatform(spec, options) {
  return cached(`platform-status-v1-${spec.id}`, async () => {
    const [summary, compFeed] = await Promise.all([
      fetchJson(spec.summaryUrl, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }),
      spec.componentsUrl
        ? fetchJson(spec.componentsUrl, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }).catch(() => ({ components: [] }))
        : Promise.resolve({ components: [] }),
    ]);
    const pageStatus = summary.page?.status || "unknown";
    const components = (compFeed.components || [])
      .filter((c) => c?.name)
      .map((c) => ({
        id: c.id,
        name: normalizeRailwayRegionName(c.name),
        status: c.status || "unknown",
        groupName: c.group?.name || "",
      }));
    const activeIncidents = Array.isArray(summary.activeIncidents) ? summary.activeIncidents : [];
    const activeMaintenances = Array.isArray(summary.activeMaintenances) ? summary.activeMaintenances : [];
    return {
      indicator: pageStatus,
      description: pageStatus === "UP" ? "All Systems Operational" : formatStatusLabel(pageStatus),
      groups: [],
      components,
      incidents: [...activeIncidents, ...activeMaintenances].map((item) => ({
        name: item.name,
        status: item.status,
        impact: item.impact || pageStatus,
        startedAt: item.started,
        resolvedAt: item.resolved || null,
        url: item.url || spec.statusUrl,
        components: [],
      })),
      openIncidents: activeIncidents.length,
    };
  }, options);
}

export async function loadPlatformRaw(id, options = {}) {
  const spec = PLATFORM_BY_ID.get(id);
  if (!spec) throw new Error(`Unknown platform: ${id}`);
  if (spec.provider === "heroku") return loadHerokuStatus(options);
  if (spec.provider === "instatus") return loadInstatusPlatform(spec, options);
  return loadStatuspagePlatform(spec, options);
}

export function extractRegions(spec, raw) {
  if (!spec?.supportsRegions || !raw || raw.error) return [];
  const components = raw.components || [];
  const groups = raw.groups || [];

  if (spec.regionMode === "aws") {
    return [...new Set(components.map((c) => c.name).filter((n) => AWS_REGION_RE.test(n)))].sort();
  }
  if (spec.regionMode === "fly") {
    return [...new Set(components.map((c) => c.name).filter((n) => FLY_REGION_RE.test(n)))].sort();
  }
  if (spec.regionMode === "vercel") {
    return [...new Set(components.map((c) => c.name).filter((n) => VERCEL_REGION_RE.test(n)))].sort();
  }
  if (spec.regionMode === "do") {
    return [...new Set(components.map((c) => c.name).filter((n) => DO_REGION_RE.test(n)))].sort();
  }
  if (spec.regionMode === "groups") {
    return [...new Set(groups.map((g) => g.name).filter(Boolean))].sort();
  }
  if (spec.regionMode === "cloudflare") {
    return [...new Set(groups.map((g) => g.name).filter((n) => n && !/cloudflare sites/i.test(n)))].sort();
  }
  if (spec.regionMode === "railway") {
    return [...new Set(components.map((c) => c.name).filter((n) => RAILWAY_REGION_RE.test(n)))].sort();
  }
  return [];
}

function worstStatusFromList(items) {
  let worstKind = "ok";
  let worstRaw = "operational";
  for (const item of items) {
    const k = impactKind(item.status);
    if (worseKind(worstKind, k) !== worstKind) {
      worstKind = k;
      worstRaw = item.status;
    }
  }
  return { kind: worstKind, status: worstRaw };
}

function matchingRegionComponents(spec, raw, region) {
  const target = String(region || "").toLowerCase();
  const components = raw.components || [];
  const groups = raw.groups || [];

  if (spec.regionMode === "groups" || spec.regionMode === "cloudflare") {
    const group = groups.find((g) => String(g.name || "").toLowerCase() === target);
    if (!group) return { group: null, items: [] };
    return {
      group,
      items: components.filter((c) => c.groupId === group.id),
    };
  }
  return {
    group: null,
    items: components.filter((c) => String(c.name || "").toLowerCase() === target),
  };
}

function windowsForNames(incidents, namesSet) {
  return (incidents || [])
    .filter((incident) => {
      const comps = incident.components || [];
      if (!comps.length) return true;
      return comps.some((name) => namesSet.has(String(name).toLowerCase()));
    })
    .map((incident) => {
      const start = new Date(incident.startedAt).getTime();
      let end = new Date(incident.resolvedAt || Date.now()).getTime();
      if (Number.isFinite(start) && Number.isFinite(end) && end < start) end = start;
      return { start, end, kind: impactKind(incident.impact) };
    })
    .filter((w) => Number.isFinite(w.start) && Number.isFinite(w.end));
}

export function evaluatePlatform(entry, raw) {
  const spec = PLATFORM_BY_ID.get(entry.id);
  const region = spec?.supportsRegions ? String(entry.region || "").trim() : "";
  const key = region ? `${spec.id}:${region}` : spec.id;

  if (!raw || raw.error) {
    return {
      id: spec.id,
      key,
      name: spec.name,
      sublabel: spec.sublabel,
      category: spec.category,
      statusUrl: spec.statusUrl,
      region,
      supportsRegions: spec.supportsRegions,
      error: raw?.error || "Unavailable",
      kind: "medium",
      label: raw?.error || "Unavailable",
      openIncidents: 0,
      windows: [],
    };
  }

  if (spec.provider === "heroku") {
    const apps = (raw.systems || []).find((item) => item.system === "Apps");
    const kind = impactKind(apps?.status);
    const openIncidents = (raw.incidents || []).length;
    const label = openIncidents ? `${openIncidents} incident${openIncidents === 1 ? "" : "s"}` : "Operational";
    return {
      id: spec.id,
      key,
      name: spec.name,
      sublabel: spec.sublabel,
      category: spec.category,
      statusUrl: spec.statusUrl,
      region: "",
      supportsRegions: false,
      kind,
      label,
      openIncidents,
      windows: raw.windows || [],
    };
  }

  if (region) {
    const { group, items } = matchingRegionComponents(spec, raw, region);
    if (!items.length && !group) {
      return {
        id: spec.id,
        key,
        name: spec.name,
        sublabel: spec.sublabel,
        category: spec.category,
        statusUrl: spec.statusUrl,
        region,
        supportsRegions: spec.supportsRegions,
        kind: "medium",
        label: "Region not found",
        openIncidents: 0,
        windows: [],
      };
    }
    const { kind, status } = items.length
      ? worstStatusFromList(items)
      : { kind: impactKind(group.status), status: group.status };
    const nameSet = new Set([region.toLowerCase(), ...items.map((c) => String(c.name || "").toLowerCase())]);
    const windows = windowsForNames(raw.incidents || [], nameSet);
    const label = kind === "ok" ? "Operational" : formatStatusLabel(status, "Operational");
    return {
      id: spec.id,
      key,
      name: spec.name,
      sublabel: spec.sublabel,
      category: spec.category,
      statusUrl: spec.statusUrl,
      region,
      supportsRegions: spec.supportsRegions,
      kind,
      label,
      openIncidents: 0,
      windows,
    };
  }

  const kind = impactKind(raw.indicator);
  const openIncidents = raw.openIncidents || 0;
  const label = openIncidents
    ? `${openIncidents} incident${openIncidents === 1 ? "" : "s"}`
    : formatStatusLabel(raw.indicator === "none" ? "operational" : raw.description || raw.indicator);

  return {
    id: spec.id,
    key,
    name: spec.name,
    sublabel: spec.sublabel,
    category: spec.category,
    statusUrl: spec.statusUrl,
    region: "",
    supportsRegions: spec.supportsRegions,
    kind,
    label,
    openIncidents,
    windows: incidentWindows(raw.incidents || []),
  };
}

export async function attachAllStatusBars(shopify, evaluatedPlatforms, selectedShopifyComponents = DEFAULT_SHOPIFY_COMPONENTS) {
  const apiKind = impactKind(shopify.api?.status || shopify.indicator);
  const adminKind = impactKind(shopify.admin?.status || shopify.indicator);
  const shopifyKind = worseKind(apiKind, adminKind);

  const compByName = new Map((shopify.components || []).map((c) => [String(c.name || "").toLowerCase(), c]));
  const pickedNames = Array.isArray(selectedShopifyComponents) ? selectedShopifyComponents : DEFAULT_SHOPIFY_COMPONENTS;
  const resolvedComponents = pickedNames.map((name) => {
    const match = compByName.get(String(name).toLowerCase());
    const status = match?.status || (shopify.error ? "unknown" : shopify.indicator || "unknown");
    const kind = impactKind(status);
    const historyField =
      name === "API & Mobile"
        ? "shopifyApi"
        : name === "Admin"
          ? "shopifyAdmin"
          : `shopifyComp:${String(name).toLowerCase()}`;
    return {
      name: match?.name || name,
      sublabel: shopifyComponentSublabel(match?.name || name),
      status,
      kind,
      historyField,
    };
  });

  const snapshot = {
    at: Date.now(),
    shopify: shopifyKind,
    shopifyApi: apiKind,
    shopifyAdmin: adminKind,
  };
  for (const comp of resolvedComponents) {
    snapshot[comp.historyField] = comp.kind;
  }
  for (const platform of evaluatedPlatforms) {
    snapshot[platform.key] = platform.kind;
  }

  const history = await writeStatusHistory(snapshot);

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
      selectedComponents: resolvedComponents.map((comp) => ({
        name: comp.name,
        sublabel: comp.sublabel,
        status: comp.status,
        kind: comp.kind,
        bars: hourBars(incidentWindows(shopify.incidents || [], comp.name), comp.kind, history, comp.historyField),
      })),
    },
    platforms: evaluatedPlatforms.map((platform) => {
      const { windows, ...rest } = platform;
      return {
        ...rest,
        bars: hourBars(windows || [], platform.kind, history, platform.key),
      };
    }),
  };
}

export async function listCatalogWithRegions(inventory) {
  const selectedList = normalizeSelectedPlatforms(inventory);
  const selectedById = new Map(selectedList.map((item) => [item.id, item]));
  const selectedShopify = new Set(normalizeShopifyComponents(inventory).map((n) => n.toLowerCase()));

  const [shopifyRaw, items] = await Promise.all([
    loadShopifyStatus({ fresh: false }).catch(() => ({ components: [] })),
    Promise.all(
      PLATFORM_CATALOG.map(async (spec) => {
        const picked = selectedById.get(spec.id);
        let regions = [];
        if (spec.supportsRegions) {
          try {
            const raw = await loadPlatformRaw(spec.id, { fresh: false });
            regions = extractRegions(spec, raw);
          } catch {
            regions = [];
          }
        }
        return {
          id: spec.id,
          name: spec.name,
          sublabel: spec.sublabel,
          category: spec.category,
          description: spec.description,
          statusUrl: spec.statusUrl,
          supportsRegions: spec.supportsRegions,
          selected: Boolean(picked),
          region: picked?.region || "",
          regions,
        };
      })
    ),
  ]);

  const shopifyComponents = (shopifyRaw.components || []).map((c) => ({
    name: c.name,
    sublabel: shopifyComponentSublabel(c.name),
    status: c.status || "unknown",
    selected: selectedShopify.has(String(c.name || "").toLowerCase()),
  }));

  return { shopifyComponents, platforms: items };
}
