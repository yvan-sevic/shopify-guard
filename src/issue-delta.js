import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(ROOT, "..", "data");
const DELTA_FILE = path.join(DATA_DIR, "issue-delta.json");
const SECTIONS = ["feed", "apps", "apps-remix", "apps-extension", "hits", "hits-shopify", "hits-server", "breached", "third-party", "act-now"];

let writeChain = Promise.resolve();

function unique(ids) {
  return [...new Set((ids || []).filter(Boolean))].sort();
}

function emptyIds() {
  return Object.fromEntries(SECTIONS.map((section) => [section, []]));
}

function findingAcked(report, appName, title) {
  const app = (report.apps || []).find((item) => item.name === appName);
  return (app?.findings || []).some((finding) => finding.title === title && finding.acknowledged);
}

function repoCveFindingAcked(report, appName, repoName) {
  const app = (report.apps || []).find((item) => item.name === appName);
  return (app?.findings || []).some(
    (finding) => finding.acknowledged && finding.title.startsWith(`${repoName}: `) && / dependency CVEs?$/.test(finding.title)
  );
}

function appKind(app) {
  return app?.kind === "extension" ? "extension" : "remix";
}

function hitSurface(hit) {
  return hit?.surface === "server" ? "server" : "shopify";
}

export function breachIssueId(item) {
  return `${item.id}|${item.tech}`;
}

export function collectIssueIds(report) {
  const ids = emptyIds();

  for (const item of report.feed || []) {
    ids.feed.push(item.id || `${item.date}|${item.title}`);
  }

  for (const app of report.apps || []) {
    const kind = appKind(app);
    for (const finding of app.findings || []) {
      if (finding.acknowledged) continue;
      const id = `${app.name}|${finding.id || finding.title}`;
      ids.apps.push(id);
      ids[kind === "extension" ? "apps-extension" : "apps-remix"].push(id);
    }
  }

  for (const hit of report.hits || []) {
    if (findingAcked(report, hit.app, `${hit.repo}: ${hit.package} is behind`)) continue;
    const id = `sdk:${hit.app}|${hit.repo}|${hit.package}|${hit.advisory?.id || hit.advisory?.cve || "advisory"}`;
    ids.hits.push(id);
    ids[hitSurface(hit) === "server" ? "hits-server" : "hits-shopify"].push(id);
  }

  for (const cve of report.dependencyCves || []) {
    const openRepos = (cve.repos || []).filter((entry) => !repoCveFindingAcked(report, entry.app, entry.repo));
    if (!openRepos.length) continue;
    const id = `cve:${cve.id}|${cve.package}`;
    ids.hits.push(id);
    if (openRepos.some((entry) => hitSurface(entry) !== "server")) ids["hits-shopify"].push(id);
    if (openRepos.some((entry) => hitSurface(entry) === "server")) ids["hits-server"].push(id);
  }

  for (const item of report.breaches || []) {
    if (!item.installed) continue;
    ids.breached.push(breachIssueId(item));
  }

  for (const app of report.thirdParty || []) {
    for (const incident of app.incidents || []) {
      ids["third-party"].push(`${app.name}|${incident.date}|${incident.title}`);
    }
  }

  for (const item of report.actNow || []) {
    ids["act-now"].push(`flag:${item.name}|${item.reason || item.action || ""}`);
  }
  for (const item of report.deadlines || []) {
    if (item.daysUntil > 21) continue;
    ids["act-now"].push(`deadline:${item.date}|${item.title}`);
  }

  for (const section of SECTIONS) ids[section] = unique(ids[section]);
  return ids;
}

function diffNew(current, baseline) {
  const previous = new Set(baseline || []);
  return (current || []).filter((id) => !previous.has(id));
}

function mergeNew(current, previousNew, discovered) {
  const live = new Set(current || []);
  return unique([...(previousNew || []).filter((id) => live.has(id)), ...(discovered || [])]);
}

async function readDelta() {
  try {
    const raw = JSON.parse(await fs.readFile(DELTA_FILE, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    return raw;
  } catch {
    return null;
  }
}

async function writeDelta(payload) {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(DELTA_FILE, JSON.stringify(payload, null, 2));
}

export async function recordIssueDelta(report, { fresh = false } = {}) {
  const current = collectIssueIds(report);
  const saved = await readDelta();
  const generatedAt = report.generatedAt || new Date().toISOString();

  if (!saved?.baseline) {
    const next = {
      baselineAt: generatedAt,
      latestAt: generatedAt,
      baseline: current,
      newIds: emptyIds(),
    };
    await writeDelta(next);
    return next.newIds;
  }

  const discovered = emptyIds();
  for (const section of SECTIONS) {
    discovered[section] = diffNew(current[section], saved.baseline[section] || []);
  }

  if (fresh) {
    const next = {
      baselineAt: generatedAt,
      latestAt: generatedAt,
      baseline: current,
      newIds: discovered,
    };
    await writeDelta(next);
    return discovered;
  }

  const merged = emptyIds();
  for (const section of SECTIONS) {
    merged[section] = mergeNew(current[section], saved.newIds?.[section], discovered[section]);
  }
  await writeDelta({
    ...saved,
    latestAt: generatedAt,
    newIds: merged,
  });
  return merged;
}

export function queueIssueDelta(report, options) {
  const run = writeChain.then(() => recordIssueDelta(report, options));
  writeChain = run.catch(() => {});
  return run;
}
