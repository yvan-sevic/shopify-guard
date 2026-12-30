import { compareVersions, parseVersion } from "./semver.js";

export function viaLabel(lockPath) {
  const parts = String(lockPath || "")
    .split("node_modules/")
    .filter(Boolean);
  if (parts.length <= 1) return null;
  return parts[parts.length - 2].replace(/\/$/, "");
}

function isMalware(vuln) {
  const hay = `${vuln?.id || ""} ${vuln?.summary || ""} ${(vuln?.aliases || []).join(" ")}`;
  return /^MAL-/i.test(vuln?.id || "") || /\b(malware|malicious package|credential steal|dependency confusion)\b/i.test(hay);
}

function kevFor(vuln, kevByCve) {
  const ids = [vuln?.cve, ...(vuln?.aliases || [])].filter(Boolean);
  for (const id of ids) {
    const hit = kevByCve.get(String(id).toUpperCase());
    if (hit) return hit;
  }
  return null;
}

function packageHits(item, apps) {
  const hits = [];
  for (const app of apps) {
    for (const repo of app.repos) {
      for (const pkg of repo.lockPackages || []) {
        if (!(item.packages || []).includes(pkg.name)) continue;
        const via = viaLabel(pkg.path);
        const affectedVersions = item.affectedVersions || [];
        const affected = affectedVersions.length ? affectedVersions.includes(pkg.version) : Boolean(item.affected !== false);
        hits.push({
          app: app.name,
          kind: app.kind || "remix",
          repo: repo.repo,
          package: pkg.name,
          installed: pkg.version,
          via,
          need: item.needByPackage?.[`${pkg.name}@${pkg.version}`] || item.patched || null,
          affected: item.match === "reference-nested" && via ? false : affected,
        });
      }
    }
  }
  return hits;
}

function nodeHits(item, apps) {
  const hits = [];
  for (const app of apps) {
    for (const repo of app.repos) {
      if (!repo.node?.major) continue;
      if ((item.notAffectedMajors || []).includes(repo.node.major)) continue;
      if (!(item.affectedMajors || []).includes(repo.node.major)) continue;
      hits.push({
        app: app.name,
        kind: app.kind || "remix",
        repo: repo.repo,
        package: "Node.js",
        installed: repo.node.image || `Node ${repo.node.major}`,
        via: null,
        need: item.patched || null,
        affected: true,
      });
    }
  }
  return hits;
}

export function matchBreaches(apps, catalog) {
  return (catalog.items || [])
    .map((item) => {
      const hits = item.match === "node-major" ? nodeHits(item, apps) : packageHits(item, apps);
      const affectedHits = hits.filter((hit) => hit.affected);
      const installed = hits.length > 0;
      return {
        ...item,
        hits,
        affectedHits,
        installed,
        affected: affectedHits.length > 0,
      };
    })
    .filter((item) => item.installed);
}

export function buildLiveCatalog({ osvMatches, kev, nodeAdvisories }) {
  const kevByCve = new Map((kev || []).map((item) => [String(item.cve || "").toUpperCase(), item]));
  const items = [];
  const seen = new Set();

  for (const match of osvMatches || []) {
    for (const vuln of match.vulns || []) {
      const kevHit = kevFor(vuln, kevByCve);
      const malware = isMalware(vuln);
      if (!kevHit && !malware) continue;
      const id = vuln.id || vuln.cve;
      if (!id || seen.has(`${id}|${match.name}`)) continue;
      seen.add(`${id}|${match.name}`);
      items.push({
        id,
        date: (kevHit?.date || vuln.publishedAt || "").slice(0, 10) || new Date().toISOString().slice(0, 10),
        kind: malware ? "malware" : "exploited",
        severity: "critical",
        tech: match.name,
        packages: [match.name],
        cve: vuln.cve || kevHit?.cve || null,
        ghsa: /^GHSA-/i.test(vuln.id) ? vuln.id : null,
        title: kevHit?.title || vuln.summary || id,
        summary: kevHit?.summary || vuln.summary || id,
        status: malware ? "Malicious package reported by OSV" : "CISA Known Exploited Vulnerability",
        whyShopify: malware
          ? "A malicious package in a Shopify app lockfile can steal tokens or plant a backdoor on a developer or server machine."
          : "CISA lists this CVE as exploited in the wild. Shopify apps that still install the affected version remain exposed.",
        match: match.name === "vite" || match.name === "vite-plus" ? "reference-nested" : "versions",
        affectedVersions: [match.version],
        patched: vuln.fixed || null,
        needByPackage: { [`${match.name}@${match.version}`]: vuln.fixed || null },
        actions: [
          vuln.fixed
            ? `Upgrade ${match.name} to ${vuln.fixed} or later and regenerate the lockfile.`
            : `Remove or replace ${match.name} ${match.version} and reinstall from a clean lockfile.`,
          malware
            ? "If this version was installed, rotate npm, Shopify, and cloud credentials from a clean machine."
            : "Confirm every copy in the lockfile, including nested ones, is on a fixed version.",
        ],
        sources: [
          { label: vuln.id, url: vuln.url || `https://osv.dev/vulnerability/${encodeURIComponent(vuln.id)}` },
          ...(kevHit ? [{ label: "CISA KEV", url: kevHit.url }] : []),
        ],
      });
    }
  }

  for (const advisory of nodeAdvisories || []) {
    if (!/\b(critical|exploited|memory corruption|remote code)\b/i.test(`${advisory.title} ${advisory.summary}`)) continue;
    const majors = (advisory.majors || []).filter((major) => !(advisory.notAffected || []).includes(major));
    if (!majors.length) continue;
    items.push({
      id: advisory.id,
      date: String(advisory.date || "").slice(0, 10),
      kind: "reported-exploited",
      severity: "critical",
      tech: "Node.js",
      packages: [],
      cve: null,
      ghsa: null,
      title: advisory.title,
      summary: advisory.summary,
      status: "Node.js security advisory",
      whyShopify: "Shopify Node apps parse webhook and API JSON on the server. Runtime version comes from the Dockerfile base image.",
      match: "node-major",
      affectedMajors: majors,
      notAffectedMajors: advisory.notAffected || [],
      patched: advisory.patched,
      actions: [
        advisory.patched
          ? `If a Dockerfile or Heroku runtime uses an affected Node line, upgrade to ${advisory.patched} or later and restart every Node process.`
          : "Upgrade the Docker base image to a patched Node release from the advisory.",
        "Stay on a supported Node line from the current Node.js release schedule.",
      ],
      sources: [{ label: "Node.js Security", url: advisory.url }],
    });
  }

  return { items };
}

export function applyViteFixes(apps, breaches) {
  const viteItems = (breaches || []).filter((item) => (item.packages || []).some((name) => name === "vite" || name === "vite-plus"));
  for (const app of apps) {
    for (const repo of app.repos) {
      for (const pkg of repo.vite || []) {
        const hit = viteItems
          .flatMap((item) => item.hits || [])
          .find((entry) => entry.repo === repo.repo && entry.package === "vite" && entry.installed === pkg.locked);
        pkg.patched = hit?.need || null;
        pkg.behind = Boolean(!pkg.via && hit?.affected);
      }
    }
  }
}

export function breachFindings(breaches) {
  const findings = [];
  for (const breach of breaches) {
    const byRepo = new Map();
    for (const hit of breach.affectedHits) {
      const key = `${hit.app}|${hit.repo}`;
      if (!byRepo.has(key)) byRepo.set(key, []);
      byRepo.get(key).push(hit);
    }
    for (const hits of byRepo.values()) {
      const first = hits[0];
      const versions = hits
        .map((hit) => `${hit.package} ${hit.installed}${hit.via ? ` via ${hit.via}` : ""}`)
        .join(", ");
      findings.push({
        app: first.app,
        repo: first.repo,
        finding: {
          severity: "high",
          title: `${first.repo}: ${breach.tech} is on a breached version`,
          detail: `${breach.title}. Installed ${versions}.`,
          fix: {
            steps: breach.actions,
            command: hits
              .filter((hit) => hit.need && hit.package !== "Node.js")
              .map((hit) => `npm install ${hit.package}@${hit.need}`)
              .filter((command, index, list) => list.indexOf(command) === index),
          },
        },
      });
    }
  }
  return findings;
}

export function lockfilePackages(apps) {
  const unique = new Map();
  for (const app of apps || []) {
    for (const repo of app.repos || []) {
      for (const pkg of repo.lockPackages || []) {
        if (!pkg?.name || !pkg?.version) continue;
        unique.set(`${pkg.name}@${pkg.version}`, { name: pkg.name, version: pkg.version });
      }
    }
  }
  return [...unique.values()];
}

export function compareInstalled(installed, patched) {
  if (!installed || !patched) return false;
  if (!parseVersion(installed) || !parseVersion(patched)) return false;
  return compareVersions(installed, patched) < 0;
}
