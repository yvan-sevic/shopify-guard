import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildReport, cancelActiveScan, getScanProgress, normalizeScope, pruneCachedApps, readCachedReport, refreshPlatformsOnly, syncCachedAppMode, syncCachedThirdParty } from "./report.js";
import { normalizeAppMode } from "./feeds.js";
import { listDirectoryRepos } from "./discover.js";
import { listCatalogWithRegions, normalizeSelectedPlatforms, normalizeShopifyComponents } from "./platforms.js";
import { inferThirdPartyRisk, listThirdPartyCatalog } from "./third-party-catalog.js";
import { isAckId, writeAcks } from "./acks.js";
import { pickFolderNative } from "./folder-picker.js";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, "..", "public");
const INVENTORY = path.join(ROOT, "..", "config", "inventory.json");
const INVENTORY_EXAMPLE = path.join(ROOT, "..", "config", "inventory.example.json");
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || "127.0.0.1";

const DEFAULT_INVENTORY = {
  githubRoot: "",
  store: "Local stack",
  excludeRepos: [],
  apps: [],
  thirdParty: [],
  selectedRepos: [],
  platforms: [],
  shopifyComponents: ["Admin", "Checkout", "Storefront", "API & Mobile"],
};

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

async function loadInventory() {
  for (const file of [INVENTORY, INVENTORY_EXAMPLE]) {
    try {
      return JSON.parse(await fs.readFile(file, "utf8"));
    } catch {
      // try fallback
    }
  }
  return structuredClone(DEFAULT_INVENTORY);
}

async function saveInventory(inventory) {
  await fs.mkdir(path.dirname(INVENTORY), { recursive: true });
  await fs.writeFile(INVENTORY, JSON.stringify(inventory, null, 2) + "\n", "utf8");
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

function sendJson(res, status, payload) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(payload));
}

async function sendFile(res, filePath) {
  const ext = path.extname(filePath);
  const body = await fs.readFile(filePath);
  res.writeHead(200, {
    "Content-Type": MIME[ext] || "application/octet-stream",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

let reportChain = Promise.resolve();

function enqueueReport(task) {
  const run = reportChain.then(task, task);
  reportChain = run.catch(() => {});
  return run;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (url.pathname === "/api/progress") {
      sendJson(res, 200, getScanProgress());
      return;
    }

    if (url.pathname === "/api/repos" && req.method === "GET") {
      const inventory = await loadInventory();
      const targetRoot = url.searchParams.get("root") || null;
      const listing = await listDirectoryRepos(inventory, targetRoot);
      sendJson(res, 200, listing);
      return;
    }

    if (url.pathname === "/api/repos/browse" && req.method === "POST") {
      let payload = {};
      try {
        payload = JSON.parse((await readBody(req)) || "{}");
      } catch {
        payload = {};
      }
      const inventory = await loadInventory();
      try {
        const result = await pickFolderNative(payload.initialPath || inventory.githubRoot);
        sendJson(res, 200, result);
      } catch (error) {
        sendJson(res, 500, { error: error.message || "Could not open folder picker" });
      }
      return;
    }

    if (url.pathname === "/api/repos" && req.method === "POST") {
      let payload;
      try {
        payload = JSON.parse((await readBody(req)) || "{}");
      } catch {
        sendJson(res, 400, { error: "Invalid JSON" });
        return;
      }
      const githubRoot = String(payload.githubRoot || "").trim();
      if (!githubRoot) {
        sendJson(res, 400, { error: "Folder path is required" });
        return;
      }
      const resolvedRoot = path.resolve(githubRoot);
      try {
        const stat = await fs.stat(resolvedRoot);
        if (!stat.isDirectory()) throw new Error("Not a folder");
      } catch {
        sendJson(res, 400, { error: `Folder does not exist: ${resolvedRoot}` });
        return;
      }
      if (!Array.isArray(payload.selectedRepos)) {
        sendJson(res, 400, { error: "Expected selectedRepos array" });
        return;
      }
      const selectedRepos = [...new Set(payload.selectedRepos.map((item) => String(item || "").trim()).filter(Boolean))];
      const inventory = await loadInventory();
      inventory.githubRoot = resolvedRoot;
      inventory.selectedRepos = selectedRepos;
      if (payload.repoKinds && typeof payload.repoKinds === "object" && !Array.isArray(payload.repoKinds)) {
        const cleanedKinds = {};
        for (const [name, kind] of Object.entries(payload.repoKinds)) {
          const trimmed = String(name || "").trim();
          if (trimmed && (kind === "remix" || kind === "extension")) {
            cleanedKinds[trimmed] = kind;
          }
        }
        inventory.repoKinds = cleanedKinds;
        const lowerKinds = new Map(Object.entries(cleanedKinds).map(([k, v]) => [k.toLowerCase(), v]));
        for (const overlay of inventory.apps || []) {
          const match = (overlay.repos || []).map((r) => lowerKinds.get(String(r).toLowerCase())).find(Boolean);
          if (match) overlay.kind = match;
        }
      }
      if (payload.repoDistributions && typeof payload.repoDistributions === "object" && !Array.isArray(payload.repoDistributions)) {
        const cleanedDist = {};
        for (const [name, dist] of Object.entries(payload.repoDistributions)) {
          const trimmed = String(name || "").trim();
          if (trimmed && (dist === "public" || dist === "custom")) {
            cleanedDist[trimmed] = dist;
          }
        }
        inventory.repoDistributions = cleanedDist;
        const lowerDist = new Map(Object.entries(cleanedDist).map(([k, v]) => [k.toLowerCase(), v]));
        for (const overlay of inventory.apps || []) {
          const match = (overlay.repos || []).map((r) => lowerDist.get(String(r).toLowerCase())).find(Boolean);
          if (match) overlay.distribution = match;
        }
      }
      await saveInventory(inventory);
      await pruneCachedApps(inventory);
      sendJson(res, 200, {
        ok: true,
        githubRoot: resolvedRoot,
        selectedRepos,
        repoKinds: inventory.repoKinds || {},
        repoDistributions: inventory.repoDistributions || {},
      });
      return;
    }

    if (url.pathname === "/api/platforms" && req.method === "GET") {
      const inventory = await loadInventory();
      const catalog = await listCatalogWithRegions(inventory);
      sendJson(res, 200, catalog);
      return;
    }

    if (url.pathname === "/api/platforms" && req.method === "POST") {
      let payload;
      try {
        payload = JSON.parse((await readBody(req)) || "{}");
      } catch {
        sendJson(res, 400, { error: "Invalid JSON" });
        return;
      }
      if (!Array.isArray(payload.platforms)) {
        sendJson(res, 400, { error: "Expected platforms array" });
        return;
      }
      const platforms = normalizeSelectedPlatforms({ platforms: payload.platforms });
      const inventory = await loadInventory();
      inventory.platforms = platforms;
      if (Array.isArray(payload.shopifyComponents)) {
        inventory.shopifyComponents = normalizeShopifyComponents({ shopifyComponents: payload.shopifyComponents });
      }
      await saveInventory(inventory);
      const live = await refreshPlatformsOnly(inventory);
      sendJson(res, 200, { ok: true, platforms: live.platforms, shopify: live.shopify });
      return;
    }

    if (url.pathname === "/api/third-party" && req.method === "GET") {
      const inventory = await loadInventory();
      sendJson(res, 200, listThirdPartyCatalog(inventory));
      return;
    }

    if (url.pathname === "/api/third-party" && req.method === "POST") {
      let payload;
      try {
        payload = JSON.parse((await readBody(req)) || "{}");
      } catch {
        sendJson(res, 400, { error: "Invalid JSON" });
        return;
      }
      if (!Array.isArray(payload.thirdParty)) {
        sendJson(res, 400, { error: "Expected thirdParty array" });
        return;
      }
      const seen = new Set();
      const cleaned = [];
      for (const item of payload.thirdParty) {
        const name = String(item?.name || "").trim();
        const vendor = String(item?.vendor || "").trim() || name;
        const key = name.toLowerCase();
        if (!name || seen.has(key)) continue;
        seen.add(key);
        cleaned.push({ name, vendor, priority: inferThirdPartyRisk({ name, vendor }) });
      }
      const inventory = await loadInventory();
      const prevNames = new Set((inventory.thirdParty || []).map((a) => String(a.name || "").toLowerCase()));
      const addedApps = cleaned.filter((a) => !prevNames.has(a.name.toLowerCase()));
      inventory.thirdParty = cleaned;
      await saveInventory(inventory);
      const synced = await syncCachedThirdParty(inventory, addedApps);
      sendJson(res, 200, {
        ok: true,
        thirdParty: synced.thirdParty,
        actNow: synced.actNow,
        addedCount: addedApps.length,
      });
      return;
    }

    if (url.pathname === "/api/app-mode" && req.method === "POST") {
      let payload;
      try {
        payload = JSON.parse((await readBody(req)) || "{}");
      } catch {
        sendJson(res, 400, { error: "Invalid JSON" });
        return;
      }
      const raw = String(payload.appMode || "").trim().toLowerCase();
      if (raw !== "custom" && raw !== "public" && raw !== "both") {
        sendJson(res, 400, { error: "Expected appMode of custom, public, or both" });
        return;
      }
      const appMode = normalizeAppMode(raw);
      const inventory = await loadInventory();
      inventory.appMode = appMode;
      await saveInventory(inventory);
      await syncCachedAppMode(appMode);
      sendJson(res, 200, { ok: true, appMode });
      return;
    }

    if (url.pathname === "/api/report/cancel" && req.method === "POST") {
      cancelActiveScan();
      sendJson(res, 200, { ok: true });
      return;
    }

    if (url.pathname === "/api/report") {
      if (url.searchParams.get("cached") === "1") {
        const cached = await readCachedReport();
        if (cached) {
          sendJson(res, 200, cached);
          return;
        }
        sendJson(res, 200, { cached: false, empty: true });
        return;
      }
      let aborted = false;
      res.on("close", () => {
        if (!res.writableEnded) {
          aborted = true;
          cancelActiveScan();
        }
      });
      const inventory = await loadInventory();
      const report = await enqueueReport(() =>
        buildReport(inventory, {
          fresh: url.searchParams.get("fresh") === "1",
          scope: normalizeScope(url.searchParams.get("scope")),
          app: url.searchParams.get("app") || null,
        })
      );
      if (aborted || res.writableEnded) return;
      sendJson(res, 200, report);
      return;
    }

    if (url.pathname === "/api/acks" && req.method === "POST") {
      let payload;
      try {
        payload = JSON.parse(await readBody(req) || "{}");
      } catch {
        sendJson(res, 400, { error: "Invalid JSON" });
        return;
      }
      const ids = Array.isArray(payload.ids) ? payload.ids : payload.id ? [payload.id] : [];
      if (!ids.length || ids.some((id) => !isAckId(id)) || typeof payload.checked !== "boolean") {
        sendJson(res, 400, { error: "Expected id and checked" });
        return;
      }
      const acks = await writeAcks(ids, payload.checked);
      sendJson(res, 200, { acks });
      return;
    }

    const relative = url.pathname === "/" ? "/index.html" : url.pathname;
    const filePath = path.normalize(path.join(PUBLIC, relative));
    if (!filePath.startsWith(PUBLIC)) {
      res.writeHead(403);
      res.end("Forbidden");
      return;
    }
    await sendFile(res, filePath);
  } catch (error) {
    res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: error.message }));
  }
});

server.listen(PORT, HOST, () => {
  console.log(`shopify-guard running at http://${HOST}:${PORT}`);
});
