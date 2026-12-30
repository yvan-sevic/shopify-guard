import { cached, decodeXml, fetchJson, fetchText, parseRss, classifyChangelogAudience } from "./feeds.js";
import { inferThirdPartyCategory, inferThirdPartyRisk } from "./third-party-catalog.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const INCIDENT_RE =
  /\b(breach|breached|hijack|hijacked|skimmer|malware|delist(?:ed)?|compromised|unauthorized|security incident|data leak|stolen|exposed|supply[\s-]?chain|fake checkout|attack)\b/i;
const GENERIC_VENDOR = new Set(["helium", "flow", "shopify", "data", "simple", "essential", "bird", "seal", "plus"]);
const WEAK_VENDOR_TOKEN = new Set([
  "apps",
  "app",
  "shop",
  "shops",
  "store",
  "studio",
  "digital",
  "labs",
  "tech",
  "group",
  "media",
  "online",
  "global",
  "official",
  "team",
  "company",
  "solutions",
  "software",
]);

const MONTHS = {
  january: "01",
  february: "02",
  march: "03",
  april: "04",
  may: "05",
  june: "06",
  july: "07",
  august: "08",
  september: "09",
  october: "10",
  november: "11",
  december: "12",
};

function npmLatestUrl(name) {
  return `https://registry.npmjs.org/${name.replace("/", "%2F")}/latest`;
}

async function mapPool(items, limit, worker) {
  const out = new Array(items.length);
  let next = 0;
  async function run() {
    while (next < items.length) {
      const index = next;
      next += 1;
      out[index] = await worker(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) || 0 }, run));
  return out;
}

const SHOPIFY_FETCH_LIMIT = 4;

function createLimiter(limit) {
  let active = 0;
  const waiting = [];
  const pump = () => {
    while (active < limit && waiting.length) {
      active += 1;
      const job = waiting.shift();
      job();
    }
  };
  return function limitTask(task) {
    return new Promise((resolve, reject) => {
      waiting.push(() => {
        Promise.resolve()
          .then(task)
          .then(resolve, reject)
          .finally(() => {
            active -= 1;
            pump();
          });
      });
      pump();
    });
  };
}

const limitShopify = createLimiter(SHOPIFY_FETCH_LIMIT);

async function fetchAllow(url) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const page = await limitShopify(async () => {
      const response = await fetch(url, {
        headers: { "User-Agent": "shopify-guard", Accept: "text/html,application/json,application/xml;q=0.9,*/*;q=0.8" },
        signal: AbortSignal.timeout(20000),
        redirect: "follow",
      });
      return { ok: response.ok, status: response.status, url: response.url, text: await response.text() };
    });
    if (page.status !== 429 && page.status < 500) return page;
    await new Promise((resolve) => setTimeout(resolve, 900 * (attempt + 1)));
  }
  return { ok: false, status: 429, url, text: "" };
}

function stripTags(value) {
  return decodeXml(String(value || "").replace(/<[^>]+>/g, " "))
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCharCode(parseInt(code, 16)))
    .replace(/\s+/g, " ")
    .trim();
}

function parseLongDate(value) {
  const match = String(value || "").match(
    /\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2}),\s+(20\d{2})\b/i
  );
  if (!match) return null;
  const month = MONTHS[match[1].toLowerCase()];
  return `${match[3]}-${month}-${String(match[2]).padStart(2, "0")}`;
}

function slugify(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function listingUnavailable(html) {
  return /not currently available on the Shopify App Store/i.test(html);
}

function listingTitle(html) {
  const ld = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/i)?.[1];
  if (ld) {
    try {
      const data = JSON.parse(ld);
      if (data?.name) return stripTags(data.name);
    } catch {
      // fall through to heading/title
    }
  }
  const heading = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1];
  const title = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1];
  return stripTags(heading || title || "");
}

function hasWord(hay, word) {
  const value = String(word || "").trim();
  if (value.length < 4) return false;
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`\\b${escaped}\\b`, "i").test(hay);
}

function listingVendorHay(html) {
  const parts = [];
  const ld = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/i)?.[1];
  if (ld) {
    try {
      const data = JSON.parse(ld);
      if (data?.brand) parts.push(typeof data.brand === "string" ? data.brand : data.brand.name || "");
    } catch {
      // ignore malformed listing metadata
    }
  }
  for (const match of html.matchAll(/apps\.shopify\.com\/partners\/([a-z0-9-]+)/gi)) {
    parts.push(match[1].replace(/-/g, " "));
  }
  const developer = html.match(/id="adp-developer"[\s\S]*?<\/section>/i)?.[0];
  if (developer) parts.push(stripTags(developer));
  return parts.join(" ").toLowerCase();
}

function listingHasVendor(html, app) {
  const vendor = vendorCore(app.vendor);
  if (!vendor || vendor.length < 4) return true;
  const hay = listingVendorHay(html);
  if (!hay) return vendor.toLowerCase() === "shopify" ? /shopify/i.test(listingTitle(html)) : false;
  const compactHay = hay.replace(/\s+/g, "");
  const compactVendor = vendor.toLowerCase().replace(/\s+/g, "");
  if (hay.includes(vendor.toLowerCase()) || compactHay.includes(compactVendor)) return true;
  if (vendor.toLowerCase() === "shopify") return /\bshopify\b/i.test(hay);
  const tokens = vendor
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token.length >= 4 && !GENERIC_VENDOR.has(token) && !WEAK_VENDOR_TOKEN.has(token));
  if (!tokens.length) return false;
  return hasWord(hay, tokens[0]);
}

function nameTokens(value) {
  return slugify(value)
    .split("-")
    .filter((token) => token.length > 2 && !["app", "the", "and", "for"].includes(token));
}

function vendorIsGeneric(app) {
  const vendor = vendorCore(app.vendor).toLowerCase();
  return !vendor || vendor.length < 4 || vendor === "shopify" || GENERIC_VENDOR.has(vendor);
}

function namesMatch(title, app) {
  const hay = String(title || "").toLowerCase();
  const name = String(app.name || "").toLowerCase();
  if (!hay || !name) return false;
  const compactTitle = hay.replace(/\s+\|.*/, "").trim();
  if (hay.includes(name)) return true;
  if (compactTitle.length >= 8 && name.includes(compactTitle)) return true;
  const tokens = nameTokens(name);
  if (!tokens.length) return false;
  const vendorTokens = new Set(nameTokens(vendorCore(app.vendor)));
  const hits = tokens.filter((token) => hay.includes(token));
  const required = tokens.filter((token) => token.length >= 5 && !vendorTokens.has(token));
  if (required.length) {
    const requiredHits = required.filter((token) => hay.includes(token)).length;
    if (requiredHits !== required.length) {
      const renamedOk = requiredHits >= 1 && hits.length >= Math.max(1, Math.ceil(tokens.length * 0.6));
      if (!renamedOk) return false;
    }
  }
  if (!vendorIsGeneric(app)) {
    if (hits.length >= Math.max(1, Math.ceil(tokens.length * 0.6))) return true;
    const strong = tokens.filter((token) => token.length >= 6 && !vendorTokens.has(token) && hay.includes(token));
    if (strong.length && hits.length >= Math.min(2, tokens.length)) return true;
    const nameOnly = tokens.filter((token) => !vendorTokens.has(token));
    if (!nameOnly.length) return Boolean(tokens[0] && hay.includes(tokens[0]));
    return false;
  }
  if (tokens.length === 1) return hits.length === 1;
  return hits.length >= Math.ceil(tokens.length * 0.6);
}

function listingLooksLikeApp(html, app) {
  if (!listingHasVendor(html, app)) return false;
  return namesMatch(listingTitle(html), app);
}

export async function loadNpmLatest(packageNames, options = {}) {
  const unique = [...new Set(packageNames.filter(Boolean))];
  return cached(
    `npm-latest-${unique.slice().sort().join("_")}`,
    async () => {
      const latest = {};
      await mapPool(unique, 4, async (name) => {
        try {
          const data = await fetchJson(npmLatestUrl(name), { signal: AbortSignal.timeout(9000) });
          if (data?.version) latest[name] = data.version;
        } catch {
          // keep going; missing packages stay unset
        }
      });
      return latest;
    },
    options
  );
}

export async function loadNodeCycles(options = {}) {
  return cached(
    "node-eol-v1",
    async () => {
      const data = await fetchJson("https://endoflife.date/api/nodejs.json", { signal: AbortSignal.timeout(9000) });
      return Array.isArray(data) ? data : [];
    },
    { ...options, ttl: 6 * 60 * 60 * 1000 }
  );
}

export async function loadCisaKev(options = {}) {
  return cached(
    "cisa-kev-v1",
    async () => {
      const data = await fetchJson("https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json", {
        signal: AbortSignal.timeout(15000),
      });
      return (data.vulnerabilities || []).map((item) => ({
        cve: item.cveID,
        vendor: item.vendorProject,
        product: item.product,
        title: item.vulnerabilityName,
        summary: item.shortDescription,
        date: item.dateAdded,
        dueDate: item.dueDate,
        url: `https://www.cisa.gov/known-exploited-vulnerabilities-catalog`,
      }));
    },
    { ...options, ttl: 6 * 60 * 60 * 1000 }
  );
}

export function classifyDeadlineAudience(scope, title = "", detail = "") {
  const text = String(scope || "").toLowerCase();
  if (text) {
    const hasAll = /\ball apps\b/.test(text);
    const hasCustom = /\b(custom|merchant-created)\b/.test(text);
    const hasPublic = /\b(public|app store|partner)\b/.test(text);
    if (hasAll || (hasCustom && hasPublic)) return "both";
    if (hasPublic) return "public";
    if (hasCustom) return "custom";
  }
  return classifyChangelogAudience({ title, description: `${scope || ""} ${detail || ""}` });
}

export async function loadSecurityDeadlines(options = {}) {
  return cached(
    "shopify-security-deadlines-v3",
    async () => {
      const page = await fetchAllow("https://shopify.dev/docs/apps/build/security");
      if (!page.ok) throw new Error(`security hub -> ${page.status}`);
      const html = page.text;
      const table = html.match(/<table[\s\S]*?<caption>Upcoming security deadlines<\/caption>[\s\S]*?<\/table>/i)?.[0] || "";
      const rows = [...table.matchAll(/<tr>([\s\S]*?)<\/tr>/gi)].slice(1);
      const deadlines = [];
      for (const row of rows) {
        const cells = [...row[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((cell) => stripTags(cell[1]));
        if (cells.length < 4) continue;
        const date = parseLongDate(cells[0]);
        if (!date) continue;
        deadlines.push({
          date,
          title: `${cells[2]}: ${cells[1]}`,
          detail: cells[3],
          scope: cells[1],
          audience: classifyDeadlineAudience(cells[1], cells[2], cells[3]),
          source: "https://shopify.dev/docs/apps/build/security",
        });
      }
      return deadlines;
    },
    { ...options, ttl: 6 * 60 * 60 * 1000 }
  );
}

export async function loadChangelogFeedItems(options = {}) {
  return cached(
    "shopify-changelog-deadlines-v1",
    async () => {
      const xml = await fetchText("https://shopify.dev/changelog/feed.xml");
      return parseRss(xml, 120);
    },
    options
  );
}

export async function loadChangelogDeadlines(changelogItems = []) {
  const deadlines = [];
  const seen = new Set();
  for (const item of changelogItems || []) {
    const hay = `${item.title} ${item.description || ""}`;
    if (!/\b(deadline|starting|until|before|stops?|required|no longer)\b/i.test(hay)) continue;
    const date = parseLongDate(hay);
    if (!date) continue;
    const key = `${date}|${item.title}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deadlines.push({
      date,
      title: item.title,
      detail: item.description || item.title,
      audience: item.audience || classifyChangelogAudience(item),
      source: item.link,
    });
  }
  return deadlines;
}

export async function loadNodeAdvisories(options = {}) {
  return cached(
    "node-advisories-v1",
    async () => {
      const xml = await fetchText("https://nodejs.org/en/feed/vulnerability.xml");
      const items = parseRss(xml, 8);
      const advisories = [];
      for (const item of items) {
        let page = "";
        try {
          page = await fetchText(item.link);
        } catch {
          page = `${item.title} ${item.description || ""}`;
        }
        const text = stripTags(page);
        const majors = [...text.matchAll(/\bNode(?:\.js)?\s+(\d{1,2})\b/gi)].map((match) => Number(match[1]));
        const patched = [...text.matchAll(/\b(\d{1,2}\.\d{1,2}\.\d+)\b/g)].map((match) => match[1]);
        const notAffected = [...text.matchAll(/Node(?:\.js)?\s+(\d{1,2})\s+and\s+(\d{1,2})\s+are not affected/gi)].flatMap(
          (match) => [Number(match[1]), Number(match[2])]
        );
        advisories.push({
          id: item.link || item.title,
          date: item.date,
          title: item.title,
          summary: text.slice(0, 280),
          url: item.link,
          majors: [...new Set(majors.filter((major) => Number.isFinite(major)))],
          notAffected: [...new Set(notAffected)],
          patched: patched[0] || null,
        });
      }
      return advisories;
    },
    { ...options, ttl: 6 * 60 * 60 * 1000 }
  );
}

function listingResult(handle, page) {
  return {
    handle,
    url: page.url,
    available: page.ok && !listingUnavailable(page.text),
    unavailable: page.ok && listingUnavailable(page.text),
  };
}

async function fetchListing(handle) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const page = await fetchAllow(`https://apps.shopify.com/${handle}`);
      if (page.status === 429 || page.status >= 500) {
        await new Promise((resolve) => setTimeout(resolve, 900 * (attempt + 1)));
        continue;
      }
      return page;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 400 * (attempt + 1)));
    }
  }
  return { ok: false, status: 0, url: `https://apps.shopify.com/${handle}`, text: "" };
}

function unique(values) {
  return [...new Set(values.filter(Boolean))];
}

function handleFromTarget(target) {
  try {
    const url = new URL(target, "https://apps.shopify.com");
    return url.pathname.replace(/^\//, "").split("/")[0].toLowerCase() || null;
  } catch {
    return null;
  }
}

function slugGuesses(app) {
  const name = slugify(app.name);
  const vendor = slugify(vendorCore(app.vendor));
  return unique([
    name,
    name.replace(/-app$/, ""),
    name.replace(/-and-/g, "-"),
    vendor ? `${vendor}-${name}` : null,
    vendorIsGeneric(app) ? null : slugify(app.vendor),
  ]);
}

function searchQueries(app) {
  const cleaned = String(app.name || "")
    .replace(/[:|&+/–—,.-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const tokens = nameTokens(cleaned);
  const vendor = vendorCore(app.vendor);
  return unique([
    app.name,
    cleaned,
    tokens.join(" "),
    tokens.slice(0, 3).join(" "),
    tokens.slice(0, 2).join(" "),
    tokens[0],
    vendor && tokens[0] && vendor.toLowerCase() !== String(tokens[0]).toLowerCase()
      ? `${vendor} ${tokens.slice(0, 2).join(" ")}`
      : null,
  ])
    .filter((query) => String(query).length >= 3)
    .slice(0, 6);
}

function partnerSlugs(app) {
  const vendor = vendorCore(app.vendor);
  return unique([slugify(vendor), slugify(app.vendor), slugify(vendor.split(/\s+/)[0])]);
}

function extractAppCards(html) {
  return [...String(html || "").matchAll(/data-app-card-handle-value="([^"]+)"[\s\S]{0,500}?data-app-card-name-value="([^"]+)"/g)].map(
    (match) => ({
      handle: match[1].toLowerCase(),
      name: stripTags(match[2]),
    })
  );
}

async function loadAutocomplete(query) {
  try {
    const data = await limitShopify(async () => {
      for (let attempt = 0; attempt < 4; attempt += 1) {
        try {
          return await fetchJson(`https://apps.shopify.com/search/autocomplete?q=${encodeURIComponent(query)}`, {
            signal: AbortSignal.timeout(12000),
          });
        } catch (error) {
          if (!String(error.message || "").includes("429") || attempt === 3) throw error;
          await new Promise((resolve) => setTimeout(resolve, 900 * (attempt + 1)));
        }
      }
      return { apps: [] };
    });
    return (data.apps || [])
      .map((item) => ({ name: item.name, handle: handleFromTarget(item.target) }))
      .filter((item) => item.handle);
  } catch {
    return [];
  }
}

async function loadPartnerApps(slug, options = {}) {
  if (!slug) return [];
  return cached(
    `partner-apps-v1-${slug}`,
    async () => {
      const cards = [];
      for (let page = 1; page <= 3; page += 1) {
        const url =
          page === 1 ? `https://apps.shopify.com/partners/${slug}` : `https://apps.shopify.com/partners/${slug}?page=${page}`;
        const result = await fetchAllow(url);
        if (!result.ok) break;
        const found = extractAppCards(result.text);
        if (!found.length) break;
        cards.push(...found);
        if (!result.text.includes(`page=${page + 1}`)) break;
      }
      return cards;
    },
    { ...options, ttl: 12 * 60 * 60 * 1000 }
  ).catch(() => []);
}

async function loadAppSitemap(options = {}) {
  return cached(
    "shopify-app-sitemap-en-v1",
    async () => {
      const page = await fetchAllow("https://apps.shopify.com/sitemap_apps_en.xml");
      if (!page.ok) throw new Error(`app sitemap -> ${page.status}`);
      const xml = page.text;
      return [...xml.matchAll(/https:\/\/apps\.shopify\.com\/([a-z0-9-]+)/gi)].map((match) => match[1].toLowerCase());
    },
    { ...options, ttl: 12 * 60 * 60 * 1000 }
  );
}

function sitemapCandidates(app, handles) {
  const nameTokensOnly = slugify(app.name)
    .split("-")
    .filter((token) => token.length > 2 && !["app", "the", "and", "for"].includes(token));
  const vendorTokens = slugify(vendorCore(app.vendor))
    .split("-")
    .filter((token) => token.length > 2 && !GENERIC_VENDOR.has(token));
  if (!nameTokensOnly.length && !vendorTokens.length) return [];
  return handles
    .map((handle) => ({
      handle,
      score:
        nameTokensOnly.reduce((sum, token) => sum + (handle.includes(token) ? 3 : 0), 0) +
        vendorTokens.reduce((sum, token) => sum + (handle.includes(token) ? 3 : 0), 0),
    }))
    .filter((item) => item.score >= 3)
    .sort((left, right) => {
      const leftVendor = vendorTokens.some((token) => left.handle.includes(token)) ? 1 : 0;
      const rightVendor = vendorTokens.some((token) => right.handle.includes(token)) ? 1 : 0;
      return rightVendor - leftVendor || right.score - left.score || left.handle.length - right.handle.length;
    })
    .slice(0, 8)
    .map((item) => item.handle);
}

async function resolveListing(app, sitemapHandles, options = {}) {
  const tried = new Set();
  const tryHandle = async (handle) => {
    if (!handle || tried.has(handle)) return null;
    tried.add(handle);
    const page = await fetchListing(handle);
    if (page.ok && listingLooksLikeApp(page.text, app)) return listingResult(handle, page);
    return null;
  };

  for (const handle of slugGuesses(app)) {
    const hit = await tryHandle(handle);
    if (hit) return hit;
  }

  const suggestionSets = await Promise.all(searchQueries(app).map((query) => loadAutocomplete(query)));
  const rankedSuggestions = suggestionSets
    .flat()
    .map((item) => ({ ...item, match: namesMatch(item.name, app) }))
    .filter((item) => item.match)
    .sort((left, right) => left.handle.length - right.handle.length);
  for (const item of rankedSuggestions) {
    const hit = await tryHandle(item.handle);
    if (hit) return hit;
  }

  for (const slug of partnerSlugs(app)) {
    const cards = await loadPartnerApps(slug, options);
    const ranked = cards
      .map((item) => ({ ...item, match: namesMatch(item.name, app) }))
      .filter((item) => item.match)
      .sort((left, right) => left.handle.length - right.handle.length);
    for (const item of ranked) {
      const hit = await tryHandle(item.handle);
      if (hit) return hit;
    }
  }

  for (const handle of sitemapCandidates(app, sitemapHandles || []).slice(0, 8)) {
    const hit = await tryHandle(handle);
    if (hit) return hit;
  }

  return { handle: null, url: null, available: null, unavailable: false };
}

export async function loadAppListings(apps, options = {}) {
  const list = apps || [];
  const sitemapHandles = await loadAppSitemap(options).catch(() => []);
  const resolveOne = async (app, fresh) => {
    const key = `app-listing-v17-${slugify(app.name)}-${slugify(app.vendor || "unknown")}`;
    const listing = await cached(key, () => resolveListing(app, sitemapHandles, { ...options, fresh }), {
      ...options,
      fresh,
      ttl: 12 * 60 * 60 * 1000,
    });
    if (!listing?.handle && !fresh) {
      const retried = await resolveListing(app, sitemapHandles, { ...options, fresh: true });
      if (retried?.handle) {
        await cached(key, async () => retried, { fresh: true, ttl: 12 * 60 * 60 * 1000 });
      }
      return retried;
    }
    return listing;
  };

  const results = await mapPool(list, SHOPIFY_FETCH_LIMIT, async (app) => {
    try {
      return { name: app.name, ...(await resolveOne(app, Boolean(options.fresh))) };
    } catch (error) {
      return { name: app.name, available: null, unavailable: false, error: error.message };
    }
  });

  const missing = results
    .map((item, index) => ({ item, app: list[index] }))
    .filter(({ item }) => !item.handle);
  if (!missing.length) return results;

  await new Promise((resolve) => setTimeout(resolve, 1200));
  await mapPool(missing, SHOPIFY_FETCH_LIMIT, async ({ app }) => {
    try {
      const listing = await resolveOne(app, true);
      const index = results.findIndex((item) => item.name === app.name);
      if (index >= 0) results[index] = { name: app.name, ...listing };
    } catch {
      // keep the unresolved result
    }
  });
  return results;
}

function vendorQuery(apps) {
  const names = [...new Set((apps || []).flatMap((app) => [app.vendor, app.name]).filter((value) => value && value.length > 2))];
  const chunks = [];
  for (let i = 0; i < names.length; i += 6) {
    const group = names.slice(i, i + 6).map((name) => `"${name.replace(/"/g, "")}"`);
    chunks.push(`(${group.join(" OR ")}) (breach OR hijack OR delisted OR malware OR "security incident" OR skimmer)`);
  }
  return chunks;
}

export async function fetchVendorNewsForApps(apps) {
  const queries = vendorQuery(apps);
  const items = [];
  await mapPool(queries, 3, async (query) => {
    const url = `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=en-US&gl=US&ceid=US:en`;
    try {
      const xml = await fetchText(url);
      for (const item of parseRss(xml, 12)) {
        items.push({
          title: item.title,
          summary: item.description || "",
          url: item.link,
          date: item.date,
          source: "Google News",
        });
      }
    } catch {
      // skip a failed query
    }
  });
  return items;
}

export async function loadVendorNews(apps, options = {}) {
  return cached(
    "vendor-news-v1",
    () => fetchVendorNewsForApps(apps),
    { ...options, ttl: 6 * 60 * 60 * 1000 }
  );
}

function phraseHit(hay, phrase) {
  const value = String(phrase || "").trim().toLowerCase();
  if (value.length < 4) return false;
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`\\b${escaped}\\b`, "i").test(hay);
}

function vendorCore(vendor) {
  return String(vendor || "")
    .replace(/\b(inc|llc|ltd|corporation|corp|gmbh|co)\b/gi, "")
    .replace(/[^a-z0-9]+/gi, " ")
    .trim();
}

function mentionsApp(item, app) {
  const hay = `${item.title} ${item.summary || ""}`;
  const name = String(app.name || "");
  const vendor = vendorCore(app.vendor);
  const shopifyContext = /\bshopify\b/i.test(hay);
  if (String(app.vendor || "").toLowerCase() === "shopify") {
    return phraseHit(hay, `Shopify ${name}`) || (phraseHit(hay, name) && shopifyContext && name.length > 8);
  }
  if (name.length >= 10 && phraseHit(hay, name) && (shopifyContext || phraseHit(hay, vendor) || name.length >= 18)) {
    return true;
  }
  if (vendor.length >= 4 && !GENERIC_VENDOR.has(vendor.toLowerCase()) && phraseHit(hay, vendor)) {
    return shopifyContext || phraseHit(hay, name) || vendor.length >= 5;
  }
  return false;
}

export function attachVendorIncidents(apps, newsItems, listings) {
  const listingByName = new Map((listings || []).map((item) => [item.name, item]));
  return (apps || []).map((app) => {
    const listing = listingByName.get(app.name) || null;
    const incidents = [];
    const seen = new Set();
    for (const item of newsItems || []) {
      if (!mentionsApp(item, app)) continue;
      if (!INCIDENT_RE.test(`${item.title} ${item.summary || ""}`)) continue;
      const key = (item.url || item.title).toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const date = new Date(item.date);
      incidents.push({
        date: Number.isNaN(date.getTime()) ? new Date().toISOString().slice(0, 10) : date.toISOString().slice(0, 10),
        title: item.title.replace(/\s+-\s+[^-]+$/, ""),
        summary: item.summary || item.title,
        status: listing?.unavailable ? "App Store listing unavailable" : "Reported in public security news",
        actions: [
          `Read the report and check ${app.vendor || app.name} for a vendor notice about this store.`,
          "Rotate vendor API keys if the report involves credentials, tokens, or customer data.",
          "Review the storefront and admin for unexpected scripts, redirects, or app configuration changes.",
        ],
        sources: [{ label: item.source || "News", url: item.url }],
      });
    }
    incidents.sort((left, right) => right.date.localeCompare(left.date));
    const newsDelisted = incidents.some((incident) => /\bdelist(?:ed)?\b/i.test(`${incident.title} ${incident.summary}`));
    const unavailable = Boolean(listing?.unavailable || newsDelisted);
    const priority = incidents.length || unavailable ? "high" : inferThirdPartyRisk(app);
    return {
      ...app,
      category: inferThirdPartyCategory(app),
      listing: listing ? { ...listing, unavailable } : { unavailable },
      incidents: incidents.slice(0, 3),
      priority,
      note: unavailable
        ? "App Store listing is unavailable"
        : incidents.length
          ? incidents[0].title
          : listing?.available
            ? "Listed on the Shopify App Store"
            : "No reported incident",
    };
  });
}

export function buildActNow(thirdParty) {
  const flags = [];
  for (const app of thirdParty || []) {
    if (app.listing?.unavailable) {
      flags.push({
        id: `delisted:${app.name}`,
        name: app.name,
        vendor: app.vendor,
        reason: `${app.name} is installed on the watch list and its Shopify App Store listing is unavailable.`,
        action: `Open Settings > Apps > ${app.name}, then contact the developer or uninstall.`,
      });
    } else if (app.incidents?.length) {
      flags.push({
        id: `incident:${app.name}`,
        name: app.name,
        vendor: app.vendor,
        reason: app.incidents[0].title,
        action: app.incidents[0].actions?.[0] || `Review ${app.name} with the vendor.`,
      });
    }
  }
  return flags;
}

export function upcomingDeadlines(deadlines, horizonDays = 400) {
  const now = Date.now();
  return (deadlines || [])
    .filter((item) => {
      const time = new Date(`${item.date}T00:00:00+08:00`).getTime();
      if (!Number.isFinite(time)) return false;
      const days = Math.ceil((time - now) / DAY_MS);
      return days >= -14 && days <= horizonDays;
    })
    .sort((left, right) => left.date.localeCompare(right.date));
}
