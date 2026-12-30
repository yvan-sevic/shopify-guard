import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(ROOT, "..", "data");
const HISTORY_FILE = path.join(DATA_DIR, "history.json");
const MAX_SNAPSHOTS = 90;
const MIN_INTERVAL_MS = 6 * 60 * 60 * 1000;

async function readHistory() {
  try {
    const raw = JSON.parse(await fs.readFile(HISTORY_FILE, "utf8"));
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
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

function openDependencyCveCount(report) {
  return (report.dependencyCves || []).filter((cve) =>
    (cve.repos || []).some((entry) => !repoCveFindingAcked(report, entry.app, entry.repo))
  ).length;
}

function openBreachedCount(report) {
  return (report.breaches || []).filter((item) =>
    (item.hits || []).some(
      (hit) => hit.affected && !findingAcked(report, hit.app, `${hit.repo}: ${item.tech} is on a breached version`)
    )
  ).length;
}

function summarizeReport(report) {
  let high = 0;
  let medium = 0;
  let sunsetApis = 0;
  let cleanApps = 0;

  for (const app of report.apps || []) {
    const open = (app.findings || []).filter((f) => !f.acknowledged);
    const appHigh = open.filter((f) => f.severity === "high").length;
    const appMed = open.filter((f) => f.severity === "medium").length;
    high += appHigh;
    medium += appMed;
    if (appHigh === 0) cleanApps += 1;
    sunsetApis += open.filter((finding) => /Shopify API .* is sunset/.test(finding.title)).length;
  }

  return {
    at: report.generatedAt || new Date().toISOString(),
    high,
    medium,
    depCves: openDependencyCveCount(report),
    sunsetApis,
    breached: openBreachedCount(report),
    cleanApps,
    totalApps: (report.apps || []).length,
  };
}

function metricsChanged(a, b) {
  return (
    a.high !== b.high ||
    a.medium !== b.medium ||
    a.depCves !== b.depCves ||
    a.sunsetApis !== b.sunsetApis ||
    a.breached !== b.breached ||
    a.cleanApps !== b.cleanApps
  );
}

function diff(latest, baseline) {
  if (!latest || !baseline) return null;
  return {
    high: latest.high - baseline.high,
    medium: latest.medium - baseline.medium,
    depCves: latest.depCves - baseline.depCves,
    sunsetApis: latest.sunsetApis - baseline.sunsetApis,
    cleanApps: latest.cleanApps - baseline.cleanApps,
  };
}

export async function recordSnapshot(report) {
  const snapshots = await readHistory();
  const current = summarizeReport(report);
  const last = snapshots[snapshots.length - 1];

  const elapsed = last ? Date.now() - new Date(last.at).getTime() : Infinity;
  const shouldAppend = !last || metricsChanged(last, current) || elapsed >= MIN_INTERVAL_MS;

  if (shouldAppend) {
    snapshots.push(current);
    const trimmed = snapshots.slice(-MAX_SNAPSHOTS);
    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.writeFile(HISTORY_FILE, JSON.stringify(trimmed, null, 2));
    return {
      snapshots: trimmed,
      sinceFirst: trimmed.length > 1 ? diff(trimmed[trimmed.length - 1], trimmed[0]) : null,
      sincePrev: trimmed.length > 1 ? diff(trimmed[trimmed.length - 1], trimmed[trimmed.length - 2]) : null,
    };
  }

  return {
    snapshots,
    sinceFirst: snapshots.length > 1 ? diff(snapshots[snapshots.length - 1], snapshots[0]) : null,
    sincePrev: snapshots.length > 1 ? diff(snapshots[snapshots.length - 1], snapshots[snapshots.length - 2]) : null,
  };
}
