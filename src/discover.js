import fs from "node:fs/promises";
import path from "node:path";
import { detectRepoKind, normalizeRepoDistribution, normalizeRepoKind } from "./repo-kind.js";

function repoKindMap(inventory) {
  const map = new Map();
  const raw = inventory?.repoKinds;
  if (raw && typeof raw === "object") {
    for (const [key, value] of Object.entries(raw)) {
      const normalized = normalizeRepoKind(value);
      if (normalized) map.set(String(key).toLowerCase(), normalized);
    }
  }
  return map;
}

function repoDistributionMap(inventory) {
  const map = new Map();
  const raw = inventory?.repoDistributions;
  if (raw && typeof raw === "object") {
    for (const [key, value] of Object.entries(raw)) {
      const normalized = normalizeRepoDistribution(value);
      if (normalized) map.set(String(key).toLowerCase(), normalized);
    }
  }
  return map;
}

function slugId(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

async function exists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function listDirectoryRepos(inventory, targetRoot = null) {
  const root = path.resolve(String(targetRoot || inventory.githubRoot || process.cwd()));
  let stat = null;
  try {
    stat = await fs.stat(root);
  } catch {
    return { root, exists: false, parent: path.dirname(root), mode: Array.isArray(inventory.selectedRepos) ? "selected" : "auto", repos: [] };
  }
  if (!stat.isDirectory()) {
    return { root, exists: false, parent: path.dirname(root), mode: Array.isArray(inventory.selectedRepos) ? "selected" : "auto", repos: [] };
  }

  const hasExplicit = Array.isArray(inventory.selectedRepos);
  const selectedSet = new Set((inventory.selectedRepos || []).map((n) => String(n).toLowerCase()));
  const excludedSet = new Set((inventory.excludeRepos || []).map((n) => String(n).toLowerCase()));
  const kindOverrides = repoKindMap(inventory);
  const distOverrides = repoDistributionMap(inventory);

  const overlayByRepo = new Map();
  for (const overlay of inventory.apps || []) {
    for (const r of overlay.repos || []) {
      overlayByRepo.set(String(r).toLowerCase(), overlay);
    }
  }

  let entries = [];
  try {
    entries = (await fs.readdir(root, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map((entry) => entry.name);
  } catch {
    entries = [];
  }

  const sameRoot = path.resolve(String(inventory.githubRoot || "")) === root;
  const repos = await Promise.all(
    entries.map(async (name) => {
      const full = path.join(root, name);
      const [hasShopifyToml, hasPackageJson, hasGit] = await Promise.all([
        exists(path.join(full, "shopify.app.toml")),
        exists(path.join(full, "package.json")),
        exists(path.join(full, ".git")),
      ]);
      const detected = hasShopifyToml || hasPackageJson ? await detectRepoKind(full) : null;
      const lower = name.toLowerCase();
      const overlay = overlayByRepo.get(lower) || null;
      const kindOverride = kindOverrides.get(lower) || normalizeRepoKind(overlay?.kind) || null;
      const detectedKind = detected?.kind || null;
      const distributionOverride = distOverrides.get(lower) || normalizeRepoDistribution(overlay?.distribution) || null;
      const detectedDistribution = detected?.distribution || null;
      let selected = false;
      if (sameRoot) {
        if (hasExplicit) {
          selected = selectedSet.has(lower);
        } else if (!excludedSet.has(lower)) {
          selected = Boolean(overlay || hasShopifyToml);
        }
      }
      return {
        name,
        hasShopifyToml,
        hasPackageJson,
        hasGit,
        hasExtensions: Boolean(detected?.hasExtensions),
        appName: overlay?.name || null,
        detectedKind,
        kindOverride,
        kind: kindOverride || detectedKind || null,
        detectedDistribution,
        distributionOverride,
        distribution: distributionOverride || detectedDistribution || null,
        selected,
      };
    })
  );

  repos.sort((a, b) => {
    if (a.selected !== b.selected) return a.selected ? -1 : 1;
    if (a.hasShopifyToml !== b.hasShopifyToml) return a.hasShopifyToml ? -1 : 1;
    if (a.hasPackageJson !== b.hasPackageJson) return a.hasPackageJson ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  return {
    root,
    exists: true,
    parent: path.dirname(root),
    mode: hasExplicit ? "selected" : "auto",
    repos,
  };
}

export async function discoverInventory(inventory) {
  const root = inventory.githubRoot;
  const overlays = inventory.apps || [];
  const hasExplicit = Array.isArray(inventory.selectedRepos);
  const selectedSet = new Set((inventory.selectedRepos || []).map((name) => String(name).toLowerCase()));
  const excluded = new Set((inventory.excludeRepos || []).map((name) => String(name).toLowerCase()));
  const kindOverrides = repoKindMap(inventory);
  const distOverrides = repoDistributionMap(inventory);
  const used = new Set();
  const apps = [];

  for (const overlay of overlays) {
    const repos = (overlay.repos || []).filter((repo) => {
      const lower = String(repo).toLowerCase();
      if (hasExplicit) return selectedSet.has(lower);
      return !excluded.has(lower);
    });
    if (!repos.length) continue;
    const override =
      repos.map((r) => kindOverrides.get(String(r).toLowerCase())).find(Boolean) ||
      normalizeRepoKind(overlay.kind) ||
      null;
    const distOverride =
      repos.map((r) => distOverrides.get(String(r).toLowerCase())).find(Boolean) ||
      normalizeRepoDistribution(overlay.distribution) ||
      null;
    apps.push({
      ...overlay,
      repos,
      kind: override || overlay.kind || null,
      kindOverride: override,
      distribution: distOverride || overlay.distribution || null,
      distributionOverride: distOverride,
    });
    for (const repo of repos) used.add(String(repo).toLowerCase());
  }

  let dirs = [];
  try {
    dirs = (await fs.readdir(root, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    dirs = [];
  }

  if (hasExplicit) {
    for (const repo of dirs) {
      const lower = repo.toLowerCase();
      if (used.has(lower) || !selectedSet.has(lower)) continue;
      const repos = [repo];
      if (repo.endsWith("-client")) {
        const server = repo.replace(/-client$/, "-server");
        if (dirs.includes(server) && selectedSet.has(server.toLowerCase()) && !used.has(server.toLowerCase())) {
          repos.push(server);
        }
      } else if (dirs.includes(`${repo}-server`) && selectedSet.has(`${repo}-server`.toLowerCase()) && !used.has(`${repo}-server`.toLowerCase())) {
        repos.push(`${repo}-server`);
      }
      for (const name of repos) used.add(name.toLowerCase());
      const override = repos.map((r) => kindOverrides.get(r.toLowerCase())).find(Boolean) || null;
      const distOverride = repos.map((r) => distOverrides.get(r.toLowerCase())).find(Boolean) || null;
      apps.push({
        id: slugId(repo),
        name: repo,
        kind: override,
        kindOverride: override,
        distribution: distOverride,
        distributionOverride: distOverride,
        repos,
        surfaces: [],
        host: "unknown",
      });
    }
    return { ...inventory, apps };
  }

  for (const repo of dirs) {
    const lower = repo.toLowerCase();
    if (used.has(lower) || excluded.has(lower)) continue;
    if (!(await exists(path.join(root, repo, "shopify.app.toml")))) continue;
    const repos = [repo];
    if (repo.endsWith("-client")) {
      const server = repo.replace(/-client$/, "-server");
      if (dirs.includes(server) && !used.has(server.toLowerCase())) repos.push(server);
    } else if (dirs.includes(`${repo}-server`) && !used.has(`${repo}-server`.toLowerCase())) {
      repos.push(`${repo}-server`);
    }
    for (const name of repos) used.add(name.toLowerCase());
    const override = repos.map((r) => kindOverrides.get(r.toLowerCase())).find(Boolean) || null;
    const distOverride = repos.map((r) => distOverrides.get(r.toLowerCase())).find(Boolean) || null;
    apps.push({
      id: slugId(repo),
      name: repo,
      kind: override,
      kindOverride: override,
      distribution: distOverride,
      distributionOverride: distOverride,
      repos,
      surfaces: [],
      host: "unknown",
    });
  }

  return { ...inventory, apps };
}
