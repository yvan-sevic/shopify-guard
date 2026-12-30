function normalizeAppMode(value) {
  const text = String(value || "").trim().toLowerCase();
  if (text === "public" || text === "both" || text === "custom") return text;
  return "custom";
}

function loadSavedAppMode() {
  try {
    const saved = localStorage.getItem("shopify-guard-app-mode");
    return saved ? normalizeAppMode(saved) : null;
  } catch {
    return null;
  }
}

const initialSavedAppMode = loadSavedAppMode();

const state = {
  report: null,
  appMode: initialSavedAppMode || "custom",
  appModeUserSet: Boolean(initialSavedAppMode),
  priority: "all",
  thirdPartyCategory: "all",
  breachFilter: "all",
  feedFilter: "all",
  hitsFilter: "all",
  hitsSeverity: "all",
  appTab: "remix",
  appSeverity: "all",
  hitsTab: "shopify",
  showReviewed: false,
  trendMetric: "high",
  query: "",
  view: "dashboard",
  appOrder: [],
  drawerApp: null,
  pkgShowAll: new Set(),
  pages: {
    incidents: 1,
    feed: 1,
    thirdParty: 1,
    changelog: 1,
  },
};
const PAGE_SIZE = 10;
const ackSaving = new Set();
const refreshingApps = new Set();
let loadSeq = 0;
const VIEWS = ["dashboard", "feed", "apps", "hits", "breached", "third-party", "act-now", "changelog"];

function el(html) {
  const template = document.createElement("template");
  template.innerHTML = html.trim();
  return template.content.firstElementChild;
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function badge(text, kind) {
  return `<span class="badge ${escapeHtml(kind)}">${escapeHtml(text)}</span>`;
}

function paginate(items, key, pageSize = PAGE_SIZE) {
  const total = items.length;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(Math.max(1, state.pages[key] || 1), totalPages);
  state.pages[key] = page;
  const start = (page - 1) * pageSize;
  return {
    items: items.slice(start, start + pageSize),
    page,
    totalPages,
    total,
    start: total ? start + 1 : 0,
    end: Math.min(start + pageSize, total),
  };
}

function pagerHtml(key, { page, totalPages, total, start, end }) {
  if (total <= PAGE_SIZE) return "";
  return `<div class="pager">
    <span>${start}–${end} of ${total}</span>
    <div class="pager-btns">
      <button type="button" class="pager-btn" data-page-key="${escapeHtml(key)}" data-page="${page - 1}" ${page <= 1 ? "disabled" : ""}>← Prev</button>
      <span>${page} / ${totalPages}</span>
      <button type="button" class="pager-btn" data-page-key="${escapeHtml(key)}" data-page="${page + 1}" ${page >= totalPages ? "disabled" : ""}>Next →</button>
    </div>
  </div>`;
}

function showToast({ message, tone = "info", actionLabel = null, onAction = null, timeout = 4200 } = {}) {
  const region = document.getElementById("toast-region");
  if (!region || !message) return;
  const node = el(
    `<div class="toast ${escapeHtml(tone)}" role="status">
      <span>${escapeHtml(message)}</span>
      ${actionLabel ? `<button type="button" class="toast-action">${escapeHtml(actionLabel)}</button>` : ""}
    </div>`
  );
  region.append(node);
  const dismiss = () => {
    node.remove();
  };
  if (actionLabel && onAction) {
    node.querySelector(".toast-action")?.addEventListener("click", () => {
      dismiss();
      onAction();
    });
  }
  if (timeout > 0) setTimeout(dismiss, timeout);
}

function statusKind(value) {
  if (!value) return "medium";
  const text = String(value).toLowerCase();
  if (["none", "operational", "green", "ok", "resolved"].includes(text)) return "ok";
  if (["minor", "degraded_performance", "maintenance", "under_maintenance"].includes(text)) return "medium";
  return "high";
}

function worseKind(left, right) {
  const rank = { ok: 0, medium: 1, high: 2 };
  return (rank[right] || 0) > (rank[left] || 0) ? right : left;
}

function componentStatusLabel(status) {
  if (!status || status === "unknown") return "Unavailable";
  return String(status).replace(/_/g, " ").replace(/^\w/, (letter) => letter.toUpperCase());
}

function statusBars(bars) {
  const items = bars?.length ? bars : Array.from({ length: 24 }, () => ({ kind: "unknown" }));
  const now = Date.now();
  return `<div class="status-bars">${items
    .map((bar, index) => {
      const hoursBack = items.length - 1 - index;
      const d = bar.at ? new Date(bar.at) : new Date(now - hoursBack * 3600000);
      const timeLabel = Number.isNaN(d.getTime())
        ? `${hoursBack}h ago`
        : d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
      const kind = bar.kind || "unknown";
      const stateLabel = kind === "ok" ? "Operational" : kind === "medium" ? "Degraded" : kind === "high" ? "Outage" : "No data";
      return `<i class="${escapeHtml(kind)}" title="${escapeHtml(`${timeLabel} · ${stateLabel}`)}"></i>`;
    })
    .join("")}</div>`;
}

function shortPackage(name) {
  return String(name || "").replace("@shopify/", "");
}

function formatWhen(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value || "";
  return date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function formatDay(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value || "";
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

function daysAgo(value) {
  const days = Math.floor((Date.now() - new Date(value).getTime()) / 86400000);
  if (Number.isNaN(days)) return "";
  if (days <= 0) return "today";
  return days === 1 ? "1 day ago" : `${days} days ago`;
}

function severityRank(value) {
  return { critical: 0, high: 1, medium: 2, low: 3 }[value] ?? 4;
}

function severityBucket(value) {
  const text = String(value || "").toLowerCase();
  if (text === "critical" || text === "high") return "high";
  if (text === "medium") return "medium";
  if (text === "low") return "low";
  return "medium";
}

function issueSeverity(issue) {
  if (issue.sortSeverity) return severityBucket(issue.sortSeverity);
  if (issue.severity === "ok") return "ok";
  return severityBucket(issue.severity);
}

function issueMatchesSeverity(issue, filter) {
  if (!filter || filter === "all") return true;
  return issueSeverity(issue) === filter;
}

function appKind(app) {
  return app.kind === "extension" ? "extension" : "remix";
}

function kindLabel(kind) {
  return kind === "extension" ? "Extension" : "Remix / Node";
}

function isBehindFinding(finding) {
  return / is behind$/.test(finding.title);
}

function isOpenFinding(finding) {
  return !finding.acknowledged;
}

function openFindings(app) {
  return (app.findings || []).filter(isOpenFinding);
}

function appFindings(report, appName) {
  return report.apps.find((app) => app.name === appName)?.findings || [];
}

function findMatchingFindings(report, appName, predicate) {
  return appFindings(report, appName).filter(predicate);
}

function findingAcked(report, appName, title) {
  return appFindings(report, appName).some((finding) => finding.title === title && finding.acknowledged);
}

function repoCveFindings(report, appName, repoName) {
  return findMatchingFindings(
    report,
    appName,
    (finding) => finding.title.startsWith(`${repoName}: `) && / dependency CVEs?$/.test(finding.title)
  );
}

function repoCveFindingAcked(report, appName, repoName) {
  return repoCveFindings(report, appName, repoName).some((finding) => finding.acknowledged);
}

function repoSurface(report, entry) {
  if (entry?.surface === "server" || entry?.surface === "shopify") return entry.surface;
  const repo = report.apps.find((app) => app.name === entry.app)?.repos.find((item) => item.repo === entry.repo);
  if (repo) return repo.shopifyApp ? "shopify" : "server";
  return String(entry?.repo || "").endsWith("-server") ? "server" : "shopify";
}

function openHits(report, surface = null, { includeReviewed = false } = {}) {
  return (report.hits || []).filter(
    (hit) =>
      (includeReviewed || !findingAcked(report, hit.app, `${hit.repo}: ${hit.package} is behind`)) &&
      (!surface || repoSurface(report, hit) === surface)
  );
}

function openDependencyCves(report, surface = null, { includeReviewed = false } = {}) {
  return (report.dependencyCves || [])
    .map((cve) => ({
      ...cve,
      repos: (cve.repos || []).filter(
        (entry) =>
          (includeReviewed || !repoCveFindingAcked(report, entry.app, entry.repo)) &&
          (!surface || repoSurface(report, entry) === surface)
      ),
    }))
    .filter((cve) => cve.repos.length);
}

function uniqueAdvisoryCount(report, surface = null) {
  const sdkGroups = new Set(openHits(report, surface).map((hit) => hit.advisory.id)).size;
  const depCount = openDependencyCves(report, surface).length;
  return sdkGroups + depCount;
}

function openBreaches(report) {
  return breachesOf(report).map((item) => {
    const hits = (item.hits || []).map((hit) => {
      const findings = findMatchingFindings(
        report,
        hit.app,
        (finding) => finding.title === `${hit.repo}: ${item.tech} is on a breached version`
      );
      const reviewed = Boolean(hit.affected) && findings.some((f) => f.acknowledged);
      return {
        ...hit,
        reviewed,
        rawAffected: Boolean(hit.affected),
        affected: Boolean(hit.affected) && !reviewed,
        ackIds: findings.map((f) => f.id).filter(Boolean),
      };
    });
    const affectedHits = hits.filter((hit) => hit.affected);
    const ackIds = [...new Set(hits.flatMap((hit) => hit.ackIds || []))];
    return {
      ...item,
      hits,
      affectedHits,
      ackIds,
      affected: affectedHits.length > 0,
      reviewed: Boolean(item.affected) && affectedHits.length === 0,
    };
  });
}

function issueChecks(findings, label) {
  const ids = [...new Set(findings.map((finding) => finding.id).filter(Boolean))];
  if (!ids.length) return [];
  return [
    {
      id: ids[0],
      ids,
      label,
      checked: findings.every((finding) => finding.acknowledged),
    },
  ];
}

function ackButtonHtml(ids, checked, label = "finding") {
  if (!ids?.length) return "";
  return `<button type="button" class="ack-btn ${checked ? "is-checked" : ""}" data-ack-btn="${escapeHtml(ids[0])}" data-ack-ids="${escapeHtml(
    ids.join(",")
  )}" data-ack-checked="${checked ? "1" : "0"}" aria-pressed="${checked ? "true" : "false"}" title="${
    checked ? `Unmark ${escapeHtml(label)} as reviewed` : `Mark ${escapeHtml(label)} as reviewed`
  }">${checked ? "✓ Reviewed" : "Mark reviewed"}</button>`;
}

function issueAck(checks) {
  if (!checks?.length) return "";
  return `<div class="issue-ack">${checks
    .map((check) => ackButtonHtml(check.ids, check.checked, check.label))
    .join("")}</div>`;
}

function reviewIssue(findings, issue) {
  const open = findings.filter(isOpenFinding);
  return {
    ...issue,
    severity: open.length ? issue.severity : "ok",
    sortSeverity: issue.severity,
    reviewed: open.length === 0 && findings.length > 0,
    checks: issueChecks(findings, issue.title),
  };
}

function fixBlock(fix, label = "How to fix") {
  if (!fix) return "";
  const steps = (fix.steps || fix.actions || []).map((step) => `<li>${escapeHtml(step)}</li>`).join("");
  const commands = (Array.isArray(fix.command) ? fix.command : [fix.command]).filter(Boolean);
  if (!steps && !commands.length) return "";
  const command = commands
    .map(
      (item) =>
        `<div class="command"><code>${escapeHtml(item)}</code><button type="button" class="copy" data-copy="${escapeHtml(
          item
        )}">Copy</button></div>`
    )
    .join("");
  return `<details class="fix"><summary>${escapeHtml(label)}</summary>${steps ? `<ol>${steps}</ol>` : ""}${command}</details>`;
}

function parseSemver(value) {
  const match = String(value || "").match(/(\d+)\.(\d+)\.(\d+)/);
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), raw: `${match[1]}.${match[2]}.${match[3]}` };
}

function compareSemver(left, right) {
  const a = parseSemver(left);
  const b = parseSemver(right);
  if (!a || !b) return 0;
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

function higherVersion(left, right) {
  const a = parseSemver(left);
  const b = parseSemver(right);
  if (!a) return b?.raw || right || left || null;
  if (!b) return a.raw;
  return compareSemver(a.raw, b.raw) >= 0 ? a.raw : b.raw;
}

function patchedTarget(installed, patched, latest) {
  const versions = [...String(patched || "").matchAll(/(\d+)\.(\d+)\.(\d+)/g)].map((match) => `${match[1]}.${match[2]}.${match[3]}`);
  const current = parseSemver(installed);
  const sameMajor = current ? versions.filter((version) => parseSemver(version)?.major === current.major) : [];
  const fromAdvisory = (sameMajor.length ? sameMajor : versions).sort(compareSemver).at(-1) || null;
  return higherVersion(fromAdvisory, latest);
}

function installCommands(byRepo) {
  const repos = [...byRepo.entries()].filter(([, pkgs]) => pkgs.size);
  return repos.map(([, pkgs]) => `npm install ${[...pkgs.entries()].map(([name, version]) => `${name}@^${version}`).join(" ")}`);
}

function incidentsOf(report) {
  return report.thirdParty.flatMap((app) => (app.incidents || []).map((incident) => ({ app, incident })));
}

function slugAck(value) {
  return (
    String(value || "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 100) || "item"
  );
}

function vendorAckId(vendor) {
  return `vendor:${slugAck(vendor)}`;
}

function flagAckId(item) {
  return `flag:${slugAck(item?.name)}`;
}

function isAcked(report, id) {
  return Boolean(report?.acks?.[id]);
}

function unreviewedIncidentsOf(report) {
  return incidentsOf(report).filter(({ app }) => !isAcked(report, vendorAckId(app.vendor || app.name)));
}

function unreviewedFlagsOf(report) {
  return (report.actNow || []).filter((item) => !isAcked(report, flagAckId(item)));
}

function breachesOf(report) {
  return (report.breaches || []).filter((item) => item.installed);
}

function affectedBreaches(report) {
  return openBreaches(report).filter((item) => item.affected);
}

function allFindings(report) {
  return report.apps.flatMap((app) => openFindings(app));
}

function buildTodo(report) {
  const actionable = [];
  const external = [];

  // 1. Your stack & deadlines — concrete things you can directly fix
  for (const breach of affectedBreaches(report).sort((left, right) => right.date.localeCompare(left.date))) {
    const repos = [...new Set(breach.affectedHits.map((hit) => hit.repo))];
    actionable.push({
      id: `breach:${breach.id}`,
      kind: "high",
      tag: "Stack breach",
      title: `${breach.tech}: ${breach.title}`,
      detail: `${repos.length} repo${repos.length === 1 ? "" : "s"} on an affected version. ${breach.actions?.[0] || breach.summary}`,
      href: "#breached?filter=affected",
      cta: "Fix breach →",
    });
  }
  for (const deadline of deadlinesOf(report).filter((item) => item.daysUntil <= 21)) {
    actionable.push({
      id: `deadline:${deadline.date}:${deadline.title}`,
      kind: deadline.daysUntil <= 7 ? "high" : "medium",
      tag: deadline.daysUntil < 0 ? "Overdue" : `${deadline.daysUntil}d left`,
      title: deadline.title,
      detail: deadline.detail,
      href: "#act-now",
      cta: "See deadline →",
    });
  }
  const highRemixApps = report.apps
    .filter((app) => appKind(app) === "remix" && openFindings(app).some((f) => f.severity === "high"))
    .sort(
      (a, b) =>
        openFindings(b).filter((f) => f.severity === "high").length -
        openFindings(a).filter((f) => f.severity === "high").length
    );
  for (const app of highRemixApps.slice(0, 3)) {
    const highs = openFindings(app).filter((f) => f.severity === "high");
    actionable.push({
      id: `app-high:${app.name}`,
      kind: "high",
      tag: `${highs.length} high`,
      title: `Fix ${app.name}`,
      detail: highs.map((f) => f.title).slice(0, 2).join(" · "),
      openApp: app.name,
      cta: "Open drawer →",
    });
  }
  const hmac = allFindings(report).filter((finding) => /custom app-proxy HMAC/.test(finding.title));
  if (hmac.length) {
    actionable.push({
      id: "review-custom-hmac",
      kind: "medium",
      tag: "Code review",
      title: `Review custom app-proxy HMAC in ${hmac.length} backend${hmac.length > 1 ? "s" : ""}`,
      detail: "Verify timing-safe signature comparison against the checklist.",
      href: "#apps/remix?sev=high",
      cta: "View apps →",
    });
  }
  const eol = allFindings(report).filter((finding) => /end-of-life/.test(finding.title));
  if (eol.length) {
    actionable.push({
      id: "node-eol",
      kind: "medium",
      tag: "Runtime",
      title: `Move ${eol.length} Docker image${eol.length > 1 ? "s" : ""} off end-of-life Node`,
      detail: "Upgrade base image to node:22-alpine or newer.",
      href: "#apps/remix?sev=medium",
      cta: "View apps →",
    });
  }

  // 2. External vendor notices — review once & acknowledge (out of your code control)
  const incidents = unreviewedIncidentsOf(report).sort((left, right) => right.incident.date.localeCompare(left.incident.date));
  const byVendor = new Map();
  const seenAppNames = new Set();
  for (const { app, incident } of incidents) {
    const vendor = app.vendor || app.name;
    seenAppNames.add(app.name.toLowerCase());
    if (!byVendor.has(vendor)) byVendor.set(vendor, { vendor, apps: new Set(), count: 0, latest: incident });
    const entry = byVendor.get(vendor);
    entry.apps.add(app.name);
    entry.count += 1;
  }
  for (const entry of byVendor.values()) {
    const appList = [...entry.apps];
    const title =
      entry.count > 1
        ? `${entry.vendor}: ${entry.latest.title} (+${entry.count - 1} more)`
        : `${appList[0]}: ${entry.latest.title}`;
    external.push({
      id: vendorAckId(entry.vendor),
      ackId: vendorAckId(entry.vendor),
      kind: "low",
      tag: appList.length > 1 ? `Vendor notice · ${appList.length} apps` : "Vendor notice",
      title,
      detail: entry.latest.actions?.[0] || entry.latest.summary,
      href: "#third-party?priority=breached",
      cta: "Details →",
    });
  }
  for (const flag of unreviewedFlagsOf(report)) {
    if (seenAppNames.has(String(flag.name || "").toLowerCase())) continue;
    external.push({
      id: flagAckId(flag),
      ackId: flagAckId(flag),
      kind: "low",
      tag: "Store flag",
      title: `${flag.name}: ${flag.reason || "needs review"}`,
      detail: flag.action,
      href: "#act-now",
      cta: "Details →",
    });
  }

  return { actionable, external };
}

function matchesAppMode(audience, mode = state.appMode) {
  const aud = audience || "both";
  if (mode === "both" || aud === "both") return true;
  return aud === mode;
}

function audienceTagHtml(audience, { includeAll = false } = {}) {
  const aud = audience || "both";
  if (aud === "public") return `<span class="audience-tag public">Public apps</span>`;
  if (aud === "custom") return `<span class="audience-tag custom">Custom apps</span>`;
  return includeAll ? `<span class="audience-tag both">All apps</span>` : "";
}

function appModeLabel(mode = state.appMode) {
  if (mode === "public") return "public apps";
  if (mode === "both") return "custom & public apps";
  return "custom apps";
}

function deadlinesOf(report) {
  return (report?.deadlines || []).filter((item) => matchesAppMode(item.audience));
}

function changelogOf(report) {
  return (report?.changelog || []).filter((item) => matchesAppMode(item.audience));
}

function feedOf(report) {
  return (report?.feed || []).filter((item) => matchesAppMode(item.audience));
}

function syncAppModeButtons() {
  document.querySelectorAll("#app-mode-toggle [data-app-mode]").forEach((btn) => {
    const active = btn.dataset.appMode === state.appMode;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", active ? "true" : "false");
  });
}

function setAppMode(mode, { persist = true } = {}) {
  const next = normalizeAppMode(mode);
  const changed = next !== state.appMode;
  state.appMode = next;
  state.appModeUserSet = true;
  try {
    localStorage.setItem("shopify-guard-app-mode", next);
  } catch {
    // ignore storage errors
  }
  syncAppModeButtons();
  if (changed) {
    state.pages.feed = 1;
    state.pages.changelog = 1;
    if (state.report) {
      state.report.appMode = next;
      render(state.report, { preserveOrder: true, preserveScroll: true });
    }
  }
  if (persist) {
    fetch("/api/app-mode", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ appMode: next }),
    }).catch(() => {});
  }
}

function recentFeedCount(report, days = 30) {
  const cutoff = Date.now() - days * 86400000;
  return feedOf(report).filter((item) => new Date(item.date).getTime() >= cutoff).length;
}

function parseRoute(raw) {
  const clean = String(raw || "dashboard").replace(/^#/, "").trim();
  const [pathPart, queryPart = ""] = clean.split("?");
  const params = new URLSearchParams(queryPart);
  const [base, sub] = pathPart.split("/");
  const normalized = base === "todo" ? "dashboard" : base;
  const view = VIEWS.includes(normalized) ? normalized : "dashboard";
  const result = {
    view,
    appTab: state.appTab,
    hitsTab: state.hitsTab,
    params,
  };
  if (view === "apps") {
    result.appTab = sub === "extensions" || sub === "extension" ? "extension" : "remix";
  } else if (view === "hits") {
    result.hitsTab = sub === "server" || sub === "proxy" ? "server" : "shopify";
  }
  return result;
}

function buildHash() {
  const params = new URLSearchParams();
  let base = state.view;
  if (state.view === "apps") {
    base = state.appTab === "extension" ? "apps/extensions" : "apps/remix";
    if (state.appSeverity && state.appSeverity !== "all") params.set("sev", state.appSeverity);
  } else if (state.view === "hits") {
    base = state.hitsTab === "server" ? "hits/server" : "hits/shopify";
    if (state.hitsFilter && state.hitsFilter !== "all") params.set("type", state.hitsFilter);
    if (state.hitsSeverity && state.hitsSeverity !== "all") params.set("sev", state.hitsSeverity);
  } else if (state.view === "third-party") {
    if (state.priority && state.priority !== "all") params.set("priority", state.priority);
  } else if (state.view === "feed") {
    if (state.feedFilter && state.feedFilter !== "all") params.set("cat", state.feedFilter);
  } else if (state.view === "breached") {
    if (state.breachFilter && state.breachFilter !== "all") params.set("filter", state.breachFilter);
  }
  const qs = params.toString();
  return qs ? `#${base}?${qs}` : `#${base}`;
}

function syncHash() {
  const next = buildHash();
  if (location.hash !== next) history.replaceState(null, "", next);
}

function setSidebarOpen(open) {
  const sidebar = document.getElementById("sidebar");
  const backdrop = document.getElementById("sidebar-backdrop");
  if (sidebar) sidebar.classList.toggle("open", open);
  if (backdrop) backdrop.hidden = !open;
}

function syncFilterBar() {
  const bar = document.getElementById("active-filter-bar");
  const scopeEl = document.getElementById("filter-bar-scope");
  const queryEl = document.getElementById("filter-bar-query");
  if (!bar) return;
  const q = state.query.trim();
  const show = Boolean(q) && state.view !== "dashboard";
  bar.hidden = !show;
  if (show) {
    if (scopeEl) scopeEl.textContent = pageRefreshLabel(state.view);
    if (queryEl) queryEl.textContent = q;
  }
}

function syncReviewedButtons() {
  document.querySelectorAll("[data-toggle-reviewed]").forEach((btn) => {
    btn.setAttribute("aria-pressed", state.showReviewed ? "true" : "false");
    btn.textContent = state.showReviewed ? "Showing reviewed" : "Show reviewed";
  });
}

function showView(raw) {
  const { view: next, appTab, hitsTab, params } = parseRoute(raw);
  const tabChanged = state.appTab !== appTab;
  const hitsTabChanged = state.hitsTab !== hitsTab;
  state.view = next;
  if (next === "apps") {
    state.appTab = appTab;
    const sev = params.get("sev");
    if (sev && ["all", "high", "medium", "low"].includes(sev)) state.appSeverity = sev;
  } else if (next === "hits") {
    state.hitsTab = hitsTab;
    const type = params.get("type");
    const sev = params.get("sev");
    if (type && ["all", "sdk", "deps"].includes(type)) state.hitsFilter = type;
    if (sev && ["all", "high", "medium", "low"].includes(sev)) state.hitsSeverity = sev;
  } else if (next === "third-party") {
    const p = params.get("priority");
    if (p && ["all", "breached", "high", "medium", "low"].includes(p)) state.priority = p;
  } else if (next === "feed") {
    const cat = params.get("cat");
    if (cat && ["all", "breach", "shopify", "runtime", "news"].includes(cat)) state.feedFilter = cat;
  } else if (next === "breached") {
    const f = params.get("filter");
    if (f && ["all", "affected"].includes(f)) state.breachFilter = f;
  }

  document.querySelectorAll(".view").forEach((section) => {
    section.hidden = section.id !== `view-${next}`;
  });
  document.querySelectorAll(".side-nav a").forEach((link) => {
    if (link.dataset.appKind) {
      link.classList.toggle("active", next === "apps" && link.dataset.appKind === state.appTab);
    } else if (link.dataset.hitsTab) {
      link.classList.toggle("active", next === "hits" && link.dataset.hitsTab === state.hitsTab);
    } else {
      link.classList.toggle("active", link.dataset.view === next);
    }
  });
  document.querySelectorAll("#app-subnav .chip").forEach((chip) => {
    chip.classList.toggle("active", chip.dataset.appKind === state.appTab);
  });
  document.querySelectorAll("#app-severity-filters .chip").forEach((chip) => {
    chip.classList.toggle("active", chip.dataset.appSeverity === state.appSeverity);
  });
  document.querySelectorAll("#hits-subnav .chip").forEach((chip) => {
    chip.classList.toggle("active", chip.dataset.hitsTab === state.hitsTab);
  });
  document.querySelectorAll("#hits-filters .chip").forEach((chip) => {
    chip.classList.toggle("active", chip.dataset.hitsFilter === state.hitsFilter);
  });
  document.querySelectorAll("#hits-severity-filters .chip").forEach((chip) => {
    chip.classList.toggle("active", chip.dataset.hitsSeverity === state.hitsSeverity);
  });
  document.querySelectorAll("#third-party-filters .chip").forEach((chip) => {
    chip.classList.toggle("active", chip.dataset.priority === state.priority);
  });
  document.querySelectorAll("#feed-filters .chip").forEach((chip) => {
    chip.classList.toggle("active", chip.dataset.feedFilter === state.feedFilter);
  });
  document.querySelectorAll("#breach-filters .chip").forEach((chip) => {
    chip.classList.toggle("active", chip.dataset.breachFilter === state.breachFilter);
  });

  const section = document.getElementById(`view-${next}`);
  const titleEl = document.getElementById("page-title");
  const subEl = document.getElementById("page-sub");
  if (next === "apps") {
    const isExt = state.appTab === "extension";
    titleEl.textContent = isExt ? "Extension apps" : "Remix / Node apps";
    if (subEl) {
      subEl.textContent = isExt
        ? "Function, theme, and app-proxy apps. Click any card to inspect packages, scopes, and CVEs."
        : "Embedded admin apps. Click any card to inspect packages, scopes, CVEs, and fix commands.";
    }
    if (state.report && (tabChanged || params.has("sev"))) {
      setAppSeverityChipCounts(state.report);
      renderApps(state.report);
    }
  } else if (next === "hits") {
    const serverTab = state.hitsTab === "server";
    titleEl.textContent = serverTab ? "Proxy / server advisories" : "Shopify app advisories";
    if (subEl) {
      subEl.textContent = serverTab
        ? "Node CVEs on Heroku app-proxy and backend servers."
        : "Shopify SDK advisories and Node CVEs in Shopify CLI app repos.";
    }
    if (state.report && (hitsTabChanged || params.has("type") || params.has("sev"))) {
      setHitsChipCounts(state.report);
      renderHits(state.report);
    }
  } else {
    titleEl.textContent = section?.dataset.title || "Dashboard";
    if (subEl) {
      if (next === "changelog") {
        subEl.textContent = `Security, breaking, and action-required Shopify developer posts for ${appModeLabel()}.`;
      } else if (next === "act-now") {
        subEl.textContent = `Unavailable App Store listings, vendor incidents, and live Shopify deadlines for ${appModeLabel()}.`;
      } else {
        subEl.textContent = section?.dataset.sub || "";
      }
    }
    if (state.report) {
      if (next === "third-party") renderThirdParty(state.report);
      if (next === "feed") renderFeed(state.report);
      if (next === "breached") renderBreached(state.report);
      if (next === "act-now") renderActNow(state.report);
      if (next === "changelog") renderChangelog(state.report);
    }
  }
  setSidebarOpen(false);
  syncHash();
  syncRefreshButtons();
  syncFilterBar();
  syncReviewedButtons();
}

function currentRefreshScope() {
  return state.view === "dashboard" ? "all" : state.view;
}

function pageRefreshLabel(scope) {
  return (
    {
      local: "Local repos",
      platforms: "Platform statuses",
      feed: "Feed",
      apps: "Apps",
      hits: "Advisories",
      breached: "Breached",
      "third-party": "Third-party",
      "act-now": "Act now",
      changelog: "Changelog",
    }[scope] || "this page"
  );
}

function syncRefreshButtons() {
  const localButton = document.getElementById("refresh-local");
  if (localButton) {
    localButton.hidden = false;
  }
}

function newIssueIds(report, section) {
  return new Set(report.newIssues?.[section] || []);
}

function newIssueCount(report, section) {
  return (report.newIssues?.[section] || []).length;
}

function newIssueBadge(isNew) {
  return isNew ? `<span class="issue-new" title="New since last refresh">+1</span>` : "";
}

function breachIssueId(item) {
  return `${item.id}|${item.tech}`;
}

function feedIssueId(item) {
  return item.id || `${item.date}|${item.title}`;
}

function findingIssueId(app, finding) {
  return `${app.name}|${finding.id || finding.title}`;
}

function sdkHitIssueId(hit) {
  return `sdk:${hit.app}|${hit.repo}|${hit.package}|${hit.advisory?.id || hit.advisory?.cve || "advisory"}`;
}

function cveIssueId(cve) {
  return `cve:${cve.id}|${cve.package}`;
}

function incidentIssueId(app, incident) {
  return `${app.name}|${incident.date}|${incident.title}`;
}

function actNowIssueId(item) {
  return `flag:${item.name}|${item.reason || item.action || ""}`;
}

function deadlineIssueId(item) {
  return `deadline:${item.date}|${item.title}`;
}

function setNavCounts(report) {
  const remixCount = report.apps.filter((app) => appKind(app) === "remix").length;
  const extCount = report.apps.filter((app) => appKind(app) === "extension").length;
  const hitsShopify = uniqueAdvisoryCount(report, "shopify");
  const hitsServer = uniqueAdvisoryCount(report, "server");
  const counts = {
    feed: recentFeedCount(report, 30),
    apps: report.apps.length,
    "apps-remix": remixCount,
    "apps-extension": extCount,
    hits: uniqueAdvisoryCount(report),
    "hits-shopify": hitsShopify,
    "hits-server": hitsServer,
    breached: openBreaches(report).length,
    "third-party": incidentsOf(report).length,
    "act-now": (report.actNow || []).length + deadlinesOf(report).filter((d) => d.daysUntil <= 21).length,
  };
  document.querySelectorAll("[data-nav-count]").forEach((node) => {
    const key = node.dataset.navCount;
    const value = counts[key] || 0;
    node.textContent = value;
    node.hidden = value <= 0;
    if (key === "breached") node.classList.toggle("alert", affectedBreaches(report).length > 0);
  });
  document.querySelectorAll("[data-nav-new]").forEach((node) => {
    const value = newIssueCount(report, node.dataset.navNew);
    node.textContent = `+${value}`;
    node.hidden = value <= 0;
    node.title = value === 1 ? "1 new issue since last refresh" : `${value} new issues since last refresh`;
  });
  document.querySelectorAll("#app-subnav .chip").forEach((chip) => {
    const kind = chip.dataset.appKind;
    const label = chip.dataset.label || chip.textContent.replace(/\s*\d+$/, "");
    chip.dataset.label = label;
    const count = kind === "extension" ? extCount : remixCount;
    chip.innerHTML = `${escapeHtml(label)}<span class="count">${count}</span>`;
  });
}

function shortRegionLabel(region) {
  const text = String(region || "").trim();
  if (!text) return "";
  const codeMatch = text.match(/^([A-Z]{3}\d?)\s*-\s*([^,(]+)/);
  if (codeMatch) return `${codeMatch[1]} · ${codeMatch[2].trim()}`;
  const railwayMatch = text.match(/^(.+?)\s*\((Metal|GCP)\s*\/[^)]+\)$/i);
  if (railwayMatch) return `${railwayMatch[1].trim()} · ${railwayMatch[2]}`;
  return text;
}

function platformsOf(report) {
  if (Array.isArray(report?.platforms)) return report.platforms;
  const fallback = [];
  if (report?.heroku) {
    const heroku = report.heroku;
    const apps = (heroku.systems || []).find((item) => item.system === "Apps");
    const kind = statusKind(apps?.status);
    const open = (heroku.incidents || []).length;
    fallback.push({
      id: "heroku",
      name: "Heroku",
      sublabel: "apps",
      statusUrl: "https://status.heroku.com",
      region: "",
      kind,
      label: open ? `${open} incident${open === 1 ? "" : "s"}` : "Operational",
      bars: heroku.bars,
    });
  }
  if (report?.supabase) {
    const supabase = report.supabase;
    const kind = statusKind(supabase.indicator);
    const open = supabase.openIncidents || 0;
    const label = supabase.error
      ? supabase.error
      : open
        ? `${open} incident${open === 1 ? "" : "s"}`
        : componentStatusLabel(supabase.indicator === "none" ? "operational" : supabase.description || supabase.indicator);
    fallback.push({
      id: "supabase",
      name: "Supabase",
      sublabel: "status",
      statusUrl: "https://status.supabase.com",
      region: "",
      kind,
      label,
      bars: supabase.bars,
    });
  }
  return fallback;
}

function shopifyComponentsOf(report) {
  const shopify = report?.shopify || {};
  if (Array.isArray(shopify.selectedComponents)) return shopify.selectedComponents;
  return [
    {
      name: "API & Mobile",
      sublabel: "api",
      status: shopify.api?.status || shopify.indicator,
      kind: statusKind(shopify.api?.status || shopify.indicator),
      bars: shopify.api?.bars || shopify.bars,
    },
    {
      name: "Admin",
      sublabel: "admin",
      status: shopify.admin?.status || shopify.indicator,
      kind: statusKind(shopify.admin?.status || shopify.indicator),
      bars: shopify.admin?.bars || shopify.bars,
    },
  ];
}

function renderHeader(report) {
  const shopifyComps = shopifyComponentsOf(report);
  const shopifyIssue = shopifyComps.some((item) => (item.kind || statusKind(item.status)) !== "ok");
  const platformIssue = platformsOf(report).some((item) => (item.kind || "ok") !== "ok");
  const urgent =
    affectedBreaches(report).length +
    incidentsOf(report).length +
    (report.actNow || []).length +
    allFindings(report).filter((f) => f.severity === "high").length;
  const kind = shopifyIssue || platformIssue ? "high" : urgent ? "medium" : "ok";
  const label = kind === "ok" ? "Healthy" : kind === "medium" ? "Needs attention" : "Platform issue";
  const node = document.getElementById("system-status");
  node.textContent = label;
  node.className = kind;
  const dot = document.getElementById("status-dot");
  if (dot) dot.className = `pulse ${kind}`;
  document.getElementById("store-name").textContent = report.store || "Local stack";
  document.getElementById("generated").textContent = `${report.cached ? "Cached" : "Updated"} ${formatWhen(report.generatedAt)}`;
  setNavCounts(report);
}

function formatDelta(value, invertGood = true) {
  if (value === null || value === undefined) return "";
  if (value === 0) return `<span class="delta flat">0</span>`;
  const improved = invertGood ? value < 0 : value > 0;
  const arrow = value < 0 ? "↓" : "↑";
  return `<span class="delta ${improved ? "good" : "bad"}">${arrow} ${Math.abs(value)}</span>`;
}

const trendView = { points: [], W: 280, H: 136, pinned: null, active: null };

function trendMetricValue(snap, metric) {
  if (metric === "depCves") return Number(snap.depCves || 0);
  if (metric === "sunsetApis") return Number(snap.sunsetApis || 0);
  return Number(snap.high || 0);
}

function trendMetricLabel(metric) {
  if (metric === "depCves") return "CVEs";
  if (metric === "sunsetApis") return "sunset APIs";
  return "high";
}

function trendLabelMask(points) {
  const n = points.length;
  const show = Array(n).fill(n > 0 && n <= 16);
  if (n <= 16) return show;
  let minI = 0;
  let maxI = 0;
  for (let i = 1; i < n; i += 1) {
    if (points[i].val < points[minI].val) minI = i;
    if (points[i].val > points[maxI].val) maxI = i;
  }
  const chosen = [];
  const farEnough = (index) => chosen.every((other) => Math.abs(points[index].x - points[other].x) >= 16);
  const place = (index, force = false) => {
    if (index < 0 || index >= n || show[index]) return;
    if (!force && !farEnough(index)) return;
    show[index] = true;
    chosen.push(index);
  };
  place(0, true);
  place(n - 1, true);
  place(maxI, true);
  place(minI, true);
  for (let i = 1; i < n - 1; i += 1) {
    if (points[i].val !== points[i - 1].val) place(i);
  }
  if (n > 2 && show[n - 2] && points[n - 2].val === points[n - 1].val && Math.abs(points[n - 1].x - points[n - 2].x) < 16) {
    show[n - 2] = false;
  }
  return show;
}

function nearestTrendIndex(svg, clientX) {
  const rect = svg.getBoundingClientRect();
  if (!rect.width || !trendView.points.length) return 0;
  const x = ((clientX - rect.left) / rect.width) * trendView.W;
  let best = 0;
  let bestDist = Infinity;
  trendView.points.forEach((point, index) => {
    const dist = Math.abs(point.x - x);
    if (dist < bestDist) {
      bestDist = dist;
      best = index;
    }
  });
  return best;
}

function setTrendActive(chart, index, { pin = false } = {}) {
  if (!chart || !trendView.points[index]) return;
  trendView.active = index;
  if (pin) trendView.pinned = index;
  chart.querySelectorAll(".trend-point").forEach((node) => {
    node.classList.toggle("is-active", Number(node.dataset.index) === index);
  });
  const point = trendView.points[index];
  const svg = chart.querySelector(".trend-svg");
  const tip = chart.querySelector(".trend-tip");
  const readout = chart.querySelector(".trend-readout");
  const crosshair = chart.querySelector(".trend-crosshair");
  if (crosshair) {
    crosshair.setAttribute("x1", point.x);
    crosshair.setAttribute("x2", point.x);
    crosshair.classList.add("is-visible");
  }
  if (readout) {
    readout.hidden = false;
    readout.textContent = `${formatWhen(point.snap.at)} · ${point.snap.high} high · ${point.snap.medium} med · ${point.snap.depCves} CVEs · ${point.snap.sunsetApis} sunset APIs`;
  }
  if (!svg || !tip) return;
  const svgRect = svg.getBoundingClientRect();
  const chartRect = chart.getBoundingClientRect();
  const left = svgRect.left - chartRect.left + (point.x / trendView.W) * svgRect.width;
  const top = svgRect.top - chartRect.top + (point.y / trendView.H) * svgRect.height;
  tip.hidden = false;
  tip.querySelector(".trend-tip-when").textContent = formatWhen(point.snap.at);
  tip.querySelector(".trend-tip-high").textContent = `${point.val} ${trendMetricLabel(state.trendMetric)}`;
  tip.querySelector(".trend-tip-meta").textContent = `${point.snap.high} high · ${point.snap.depCves} CVEs · ${point.snap.sunsetApis} sunset`;
  const tipWidth = tip.offsetWidth || 140;
  const clampedLeft = Math.min(Math.max(left, tipWidth / 2 + 4), chartRect.width - tipWidth / 2 - 4);
  tip.style.left = `${clampedLeft}px`;
  tip.style.top = `${Math.max(top, 28)}px`;
  tip.classList.toggle("is-below", top < 46);
}

function clearTrendActive(chart, { force = false } = {}) {
  if (!chart) return;
  if (!force && trendView.pinned != null) {
    setTrendActive(chart, trendView.pinned);
    return;
  }
  trendView.active = null;
  if (force) trendView.pinned = null;
  chart.querySelectorAll(".trend-point.is-active").forEach((node) => node.classList.remove("is-active"));
  const tip = chart.querySelector(".trend-tip");
  const readout = chart.querySelector(".trend-readout");
  const crosshair = chart.querySelector(".trend-crosshair");
  if (crosshair) crosshair.classList.remove("is-visible");
  if (tip) tip.hidden = true;
  if (readout) {
    readout.hidden = true;
    readout.textContent = "";
  }
}

function smoothMonotonePath(points) {
  if (!points.length) return "";
  if (points.length === 1) return `M ${points[0].x} ${points[0].y}`;
  if (points.length === 2) return `M ${points[0].x} ${points[0].y} L ${points[1].x} ${points[1].y}`;
  const n = points.length;
  const dx = [];
  const dy = [];
  const slope = [];
  for (let i = 0; i < n - 1; i += 1) {
    dx.push(points[i + 1].x - points[i].x);
    dy.push(points[i + 1].y - points[i].y);
    slope.push(dx[i] ? dy[i] / dx[i] : 0);
  }
  const m = new Array(n).fill(0);
  m[0] = slope[0];
  m[n - 1] = slope[n - 2];
  for (let i = 1; i < n - 1; i += 1) {
    if (slope[i - 1] * slope[i] <= 0) m[i] = 0;
    else m[i] = (slope[i - 1] + slope[i]) / 2;
  }
  for (let i = 0; i < n - 1; i += 1) {
    if (slope[i] === 0) {
      m[i] = 0;
      m[i + 1] = 0;
    } else {
      const a = m[i] / slope[i];
      const b = m[i + 1] / slope[i];
      const s = a * a + b * b;
      if (s > 9) {
        const t = 3 / Math.sqrt(s);
        m[i] = t * a * slope[i];
        m[i + 1] = t * b * slope[i];
      }
    }
  }
  let d = `M ${points[0].x} ${points[0].y}`;
  for (let i = 0; i < n - 1; i += 1) {
    const step = dx[i] / 3;
    const c1x = Number((points[i].x + step).toFixed(1));
    const c1y = Number((points[i].y + m[i] * step).toFixed(1));
    const c2x = Number((points[i + 1].x - step).toFixed(1));
    const c2y = Number((points[i + 1].y - m[i + 1] * step).toFixed(1));
    d += ` C ${c1x} ${c1y}, ${c2x} ${c2y}, ${points[i + 1].x} ${points[i + 1].y}`;
  }
  return d;
}

function niceAxisMax(maxVal) {
  if (maxVal <= 3) return Math.max(3, maxVal);
  if (maxVal <= 10) return Math.ceil(maxVal / 2) * 2;
  if (maxVal <= 30) return Math.ceil(maxVal / 5) * 5;
  if (maxVal <= 100) return Math.ceil(maxVal / 10) * 10;
  return Math.ceil(maxVal / 25) * 25;
}

function renderTrendPanel(report) {
  const panel = document.getElementById("health-trend-panel");
  if (!panel) return;

  const findings = allFindings(report);
  const high = findings.filter((finding) => finding.severity === "high").length;
  const medium = findings.filter((finding) => finding.severity === "medium").length;
  const stackBreaches = affectedBreaches(report).length;
  const cleanApps = report.apps.filter((app) => !openFindings(app).some((f) => f.severity === "high")).length;
  const totalBreachedVendors = new Set(incidentsOf(report).map(({ app }) => app.vendor || app.name)).size;
  const unreviewedBreachedVendors = new Set(unreviewedIncidentsOf(report).map(({ app }) => app.vendor || app.name)).size;
  const totalStoreFlags = (report.actNow || []).length;
  const unreviewedStoreFlags = unreviewedFlagsOf(report).length;

  const stackScore = Math.max(0, 100 - high * 8 - medium * 3 - stackBreaches * 15);
  const storeScore = Math.max(0, 100 - unreviewedBreachedVendors * 10 - unreviewedStoreFlags * 4);
  const health = Math.round(stackScore * 0.65 + storeScore * 0.35);
  const healthTone = health >= 75 ? "ok" : health >= 45 ? "medium" : "high";
  const stackTone = stackScore >= 75 ? "ok" : stackScore >= 45 ? "medium" : "high";
  const storeTone = storeScore >= 75 ? "ok" : storeScore >= 45 ? "medium" : "high";
  const healthLabel = health >= 75 ? "Strong" : health >= 45 ? "Watch" : "At risk";
  const scoreTooltip = `Overall = 65% Your stack (${stackScore}/100) + 35% Store & vendors (${storeScore}/100)`;

  const storeSub = (() => {
    const unreviewedTotal = unreviewedBreachedVendors + unreviewedStoreFlags;
    if (totalBreachedVendors === 0 && totalStoreFlags === 0) return "No vendor breaches · 0 store flags";
    if (unreviewedTotal === 0) {
      return `All triaged · ${totalBreachedVendors} breached · ${totalStoreFlags} flag${totalStoreFlags === 1 ? "" : "s"}`;
    }
    return `${unreviewedBreachedVendors} of ${totalBreachedVendors} breached unreviewed · ${unreviewedStoreFlags} flag${unreviewedStoreFlags === 1 ? "" : "s"}`;
  })();

  const r = 38;
  const circ = 2 * Math.PI * r;
  const dashOffset = circ * (1 - health / 100);

  const healthHeroHtml = `
    <div class="health-hero" title="${escapeHtml(scoreTooltip)}">
      <div class="health-ring ${healthTone}">
        <svg viewBox="0 0 92 92" width="84" height="84" aria-hidden="true">
          <circle class="ring-track" cx="46" cy="46" r="${r}" />
          <circle class="ring-fill" cx="46" cy="46" r="${r}" stroke-dasharray="${circ.toFixed(1)}" stroke-dashoffset="${dashOffset.toFixed(1)}" />
        </svg>
        <div class="ring-center">
          <strong>${health}</strong>
          <span>/ 100</span>
        </div>
      </div>
      <div class="health-pillars">
        <a class="pillar" href="#apps/remix">
          <div class="pillar-head"><span>Your stack</span><strong class="${stackTone}">${stackScore}%</strong></div>
          <div class="bar"><i class="${stackTone}" style="width:${stackScore}%"></i></div>
          <span class="meta">${cleanApps}/${report.apps.length} apps clean · ${high} high · ${medium} med</span>
        </a>
        <a class="pillar" href="#third-party">
          <div class="pillar-head"><span>Store &amp; vendors</span><strong class="${storeTone}">${storeScore}%</strong></div>
          <div class="bar"><i class="${storeTone}" style="width:${storeScore}%"></i></div>
          <span class="meta">${escapeHtml(storeSub)}</span>
        </a>
      </div>
    </div>`;

  const history = report.history || { snapshots: [], sinceFirst: null };
  const snaps = history.snapshots || [];
  const latestSnap = snaps[snaps.length - 1];
  trendView.points = [];
  trendView.pinned = null;
  trendView.active = null;
  if (!latestSnap) {
    panel.innerHTML = `
      <div class="panel-head">
        <div class="health-head-left"><span>Board health &amp; trend</span><span class="badge ${healthTone}">${healthLabel}</span></div>
        <a href="#apps/remix">View apps ↗</a>
      </div>
      ${healthHeroHtml}
      <p class="meta">No trend snapshots yet — refresh to record your baseline.</p>`;
    return;
  }
  const latest = {
    ...latestSnap,
    high,
    medium,
    depCves: openDependencyCves(report).length,
    sunsetApis: findings.filter((finding) => /Shopify API .* is sunset/.test(finding.title)).length,
    cleanApps,
    totalApps: report.apps.length,
  };
  const plotSnaps = snaps.map((snap, idx) => (idx === snaps.length - 1 ? { ...snap, ...latest, at: snap.at } : snap));
  const metric = state.trendMetric || "high";
  const metricClass = metric === "depCves" ? "metric-cves" : metric === "sunsetApis" ? "metric-sunset" : "";

  const delta = history.sinceFirst;
  const W = 560;
  const H = 185;
  const padLeft = 30;
  const padRight = 14;
  const padTop = 20;
  const padBottom = 16;
  const plotH = H - padTop - padBottom;
  const plotW = W - padLeft - padRight;
  const baseY = H - padBottom;
  trendView.W = W;
  trendView.H = H;
  const values = plotSnaps.map((s) => trendMetricValue(s, metric));
  const rawMax = Math.max(...values, 1);
  const axisMax = niceAxisMax(rawMax);
  const yFor = (val) => Number((padTop + (1 - val / axisMax) * plotH).toFixed(1));

  const points = plotSnaps.map((snap, idx) => {
    const val = trendMetricValue(snap, metric);
    const x = plotSnaps.length === 1 ? padLeft + plotW : padLeft + (idx / (plotSnaps.length - 1)) * plotW;
    return { x: Number(x.toFixed(1)), y: yFor(val), val, snap };
  });
  trendView.points = points;

  let peakIdx = 0;
  for (let i = 1; i < points.length; i += 1) {
    if (points[i].val > points[peakIdx].val) peakIdx = i;
  }
  const keyIndices = new Set([0, points.length - 1, peakIdx]);

  const gridSteps = 3;
  const gridHtml = Array.from({ length: gridSteps + 1 }, (_, step) => {
    const frac = step / gridSteps;
    const tickVal = Math.round(axisMax * (1 - frac));
    const y = Number((padTop + frac * plotH).toFixed(1));
    const cls = step === gridSteps ? "trend-grid-base" : "trend-grid";
    return `<line x1="${padLeft}" y1="${y}" x2="${W - padRight}" y2="${y}" class="${cls}" />
      <text x="${padLeft - 6}" y="${y + 3}" text-anchor="end" class="trend-y-label">${tickVal}</text>`;
  }).join("");

  const linePath =
    plotSnaps.length === 1
      ? `M ${padLeft} ${points[0].y} L ${points[0].x} ${points[0].y}`
      : smoothMonotonePath(points);
  const areaPath =
    plotSnaps.length === 1
      ? `M ${padLeft} ${baseY} L ${padLeft} ${points[0].y} L ${points[0].x} ${points[0].y} L ${points[0].x} ${baseY} Z`
      : `${linePath} L ${points[points.length - 1].x} ${baseY} L ${points[0].x} ${baseY} Z`;

  const gradId = `trend-grad-${metric}`;
  const gradColor = metric === "depCves" ? "var(--medium)" : metric === "sunsetApis" ? "var(--accent)" : "var(--high)";

  const dots = points
    .map((p, idx) => {
      const isKey = keyIndices.has(idx);
      const isLast = idx === points.length - 1;
      const labelY = p.y < padTop + 14 ? p.y + 15 : p.y - 10;
      const showLabel =
        isKey &&
        (idx === 0 ||
          isLast ||
          (idx === peakIdx &&
            Math.abs(p.x - points[0].x) > 26 &&
            Math.abs(p.x - points[points.length - 1].x) > 26));
      return `<g class="trend-point${isKey ? " is-key" : ""}${showLabel ? " has-label" : ""}" data-index="${idx}">
        <circle cx="${p.x}" cy="${p.y}" r="10" class="trend-hit"></circle>
        ${isLast ? `<circle cx="${p.x}" cy="${p.y}" r="7" class="trend-halo ${metricClass}"></circle>` : ""}
        <circle cx="${p.x}" cy="${p.y}" r="${isLast ? 3.8 : 3.2}" class="trend-dot ${metricClass}"></circle>
        <text class="trend-num" x="${p.x}" y="${labelY}" text-anchor="middle">${escapeHtml(p.val)}</text>
      </g>`;
    })
    .join("");

  const svg = `<svg class="trend-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="Remediation trend over time. Hover or use arrow keys to inspect each scan.">
    <defs>
      <linearGradient id="${gradId}" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="${gradColor}" stop-opacity="0.22" />
        <stop offset="100%" stop-color="${gradColor}" stop-opacity="0.01" />
      </linearGradient>
    </defs>
    ${gridHtml}
    <line class="trend-crosshair" x1="${padLeft}" y1="${padTop}" x2="${padLeft}" y2="${baseY}" />
    <path d="${areaPath}" class="trend-area ${metricClass}" fill="url(#${gradId})" />
    <path d="${linePath}" class="trend-line ${metricClass}" />
    ${dots}
  </svg>`;

  const firstLabel = plotSnaps.length > 1 ? formatDay(plotSnaps[0].at) : "Today";
  const lastLabel = plotSnaps.length > 1 ? formatDay(latest.at) : "Baseline recorded";

  panel.innerHTML = `
    <div class="panel-head">
      <div class="health-head-left">
        <span>Board health &amp; trend</span>
        <span class="badge ${healthTone}">${healthLabel}</span>
      </div>
      <div class="health-head-right">
        <div class="seg-tabs" role="tablist" aria-label="Trend metric">
          <button type="button" data-trend-metric="high" class="${metric === "high" ? "active" : ""}">High</button>
          <button type="button" data-trend-metric="depCves" class="${metric === "depCves" ? "active" : ""}">CVEs</button>
          <button type="button" data-trend-metric="sunsetApis" class="${metric === "sunsetApis" ? "active" : ""}">Sunset</button>
        </div>
        <a href="#apps/remix">View apps ↗</a>
      </div>
    </div>
    ${healthHeroHtml}
    <div class="trend-chart" tabindex="0" aria-label="Trend by scan. Hover a point or use arrow keys.">
      ${svg}
      <div class="trend-tip" hidden>
        <span class="trend-tip-when"></span>
        <strong class="trend-tip-high"></strong>
        <span class="trend-tip-meta"></span>
      </div>
      <p class="trend-readout" hidden></p>
      <div class="trend-axis"><span>${escapeHtml(firstLabel)}</span><span>${escapeHtml(lastLabel)}</span></div>
    </div>
    <div class="trend-stats">
      <div><span class="meta">High findings</span><strong>${latest.high} ${formatDelta(delta?.high, true)}</strong></div>
      <div><span class="meta">Dependency CVEs</span><strong>${latest.depCves} ${formatDelta(delta?.depCves, true)}</strong></div>
      <div><span class="meta">Sunset APIs</span><strong>${latest.sunsetApis} ${formatDelta(delta?.sunsetApis, true)}</strong></div>
      <div><span class="meta">Clean apps</span><strong>${latest.cleanApps}/${latest.totalApps} ${formatDelta(delta?.cleanApps, false)}</strong></div>
    </div>`;
}

function renderDashboard(report) {
  const feedItems = feedOf(report);
  const findings = allFindings(report);
  const high = findings.filter((finding) => finding.severity === "high").length;
  const medium = findings.filter((finding) => finding.severity === "medium").length;
  const shopifyAdv = uniqueAdvisoryCount(report, "shopify");
  const serverAdv = uniqueAdvisoryCount(report, "server");
  const totalAdv = uniqueAdvisoryCount(report);
  const advTarget = shopifyAdv === 0 && serverAdv > 0 ? "#hits/server" : "#hits/shopify";
  const breaches = incidentsOf(report).length;
  const stackBreaches = affectedBreaches(report).length;
  const deadline = deadlinesOf(report)[0];
  const shopify = report.shopify || {};
  const platforms = platformsOf(report);

  const cleanApps = report.apps.filter((app) => !openFindings(app).some((f) => f.severity === "high")).length;
  const highApps = report.apps.length - cleanApps;
  const totalApps = report.apps.length || 1;
  const totalBreachedVendors = new Set(incidentsOf(report).map(({ app }) => app.vendor || app.name)).size;
  const unreviewedBreachedVendors = new Set(unreviewedIncidentsOf(report).map(({ app }) => app.vendor || app.name)).size;
  const totalStoreFlags = (report.actNow || []).length;
  const unreviewedStoreFlags = unreviewedFlagsOf(report).length;

  const stackScore = Math.max(0, 100 - high * 8 - medium * 3 - stackBreaches * 15);
  const storeScore = Math.max(0, 100 - unreviewedBreachedVendors * 10 - unreviewedStoreFlags * 4);
  const health = Math.round(stackScore * 0.65 + storeScore * 0.35);
  const healthTone = health >= 75 ? "ok" : health >= 45 ? "medium" : "high";
  const stackTone = stackScore >= 75 ? "ok" : stackScore >= 45 ? "medium" : "high";
  const storeTone = storeScore >= 75 ? "ok" : storeScore >= 45 ? "medium" : "high";

  const storeSub = (() => {
    const unreviewedTotal = unreviewedBreachedVendors + unreviewedStoreFlags;
    if (totalBreachedVendors === 0 && totalStoreFlags === 0) return "No vendor breaches · 0 store flags";
    if (unreviewedTotal === 0) {
      return `All triaged · ${totalBreachedVendors} breached · ${totalStoreFlags} flag${totalStoreFlags === 1 ? "" : "s"}`;
    }
    return `${unreviewedBreachedVendors} of ${totalBreachedVendors} breached unreviewed · ${unreviewedStoreFlags} flag${unreviewedStoreFlags === 1 ? "" : "s"}`;
  })();

  const apiKind = statusKind(shopify.api?.status || shopify.indicator);
  const adminKind = statusKind(shopify.admin?.status || shopify.indicator);

  document.getElementById("kpi-strip").innerHTML = `
    <a class="kpi" href="#apps/remix?sev=high" data-tone="${high ? "high" : "ok"}">
      <div class="kpi-head"><span class="kpi-label">Open high findings</span><span class="kpi-arrow">↗</span></div>
      <div class="kpi-value">${high}</div>
      <p class="kpi-sub">${highApps} of ${report.apps.length} apps need attention · ${medium} med</p>
    </a>
    <a class="kpi" href="#breached" data-tone="${stackBreaches ? "high" : "ok"}">
      <div class="kpi-head"><span class="kpi-label">Stack breaches</span><span class="kpi-arrow">↗</span></div>
      <div class="kpi-value">${stackBreaches}</div>
      <p class="kpi-sub">${stackBreaches ? affectedBreaches(report).map((b) => b.tech).join(", ") : "No affected packages"}</p>
    </a>
    <a class="kpi" href="${advTarget}" data-tone="${totalAdv ? "high" : "ok"}">
      <div class="kpi-head"><span class="kpi-label">Open advisories</span><span class="kpi-arrow">↗</span></div>
      <div class="kpi-value">${totalAdv}</div>
      <p class="kpi-sub">${shopifyAdv} Shopify apps · ${serverAdv} proxy / server</p>
    </a>
    ${
      deadline
        ? `<a class="kpi" href="#act-now" data-tone="${deadline.daysUntil < 0 ? "high" : deadline.daysUntil <= 21 ? "medium" : "ok"}">
      <div class="kpi-head"><span class="kpi-label">Next deadline</span><span class="kpi-arrow">↗</span></div>
      <div class="kpi-value">${deadline.daysUntil < 0 ? "Overdue" : `${deadline.daysUntil}d`}</div>
      <p class="kpi-sub">${escapeHtml(deadline.title)}</p>
    </a>`
        : `<a class="kpi" href="#third-party" data-tone="${breaches ? "high" : "ok"}">
      <div class="kpi-head"><span class="kpi-label">Third-party apps</span><span class="kpi-arrow">↗</span></div>
      <div class="kpi-value">${report.thirdParty.length}</div>
      <p class="kpi-sub">${breaches} with a reported breach</p>
    </a>`
    }`;

  // Start here / Action queue — split into Actionable (your stack) vs External vendor notices (acknowledgeable)
  const todoPanel = document.getElementById("todo-panel");
  if (todoPanel) {
    const { actionable, external } = buildTodo(report);
    if (!actionable.length && !external.length) {
      todoPanel.innerHTML = `<div class="panel-head"><span>Start here</span>${badge("All clear", "ok")}</div><p class="meta">No urgent fixes, deadlines, or unreviewed vendor notices.</p>`;
    } else {
      const renderRow = (item, isExternal = false) => {
        const attrs = item.openApp
          ? `href="#apps/remix" data-open-app="${escapeHtml(item.openApp)}"`
          : `href="${escapeHtml(item.href || "#dashboard")}"`;
        const dismissBtn = item.ackId
          ? `<button type="button" class="ack-btn" data-ack-btn="${escapeHtml(item.ackId)}" data-ack-ids="${escapeHtml(
              item.ackId
            )}" data-ack-checked="0" title="Acknowledge and hide from Start here">Acknowledge</button>`
          : "";
        return `<div class="todo-row ${isExternal ? "external" : escapeHtml(item.kind)}">
          <a class="todo-row-main" ${attrs}>
            <div class="todo-row-head">
              ${badge(item.tag, isExternal ? "low" : item.kind)}
              <strong>${escapeHtml(item.title)}</strong>
            </div>
            <span class="meta">${escapeHtml(item.detail)}</span>
          </a>
          <div class="todo-row-actions">
            ${dismissBtn}
            <a class="todo-row-cta" ${attrs}>${escapeHtml(item.cta || "Inspect →")}</a>
          </div>
        </div>`;
      };

      const actionableHtml = actionable.length
        ? `<div class="todo-split-label"><span>Your stack &amp; deadlines · fixable</span><span>${actionable.length}</span></div>
           <div class="todo-list">${actionable.slice(0, 4).map((item) => renderRow(item, false)).join("")}</div>`
        : `<div class="todo-split-label"><span>Your stack &amp; deadlines</span>${badge("All clear", "ok")}</div>`;

      const externalHtml = external.length
        ? `<div class="todo-split-label"><span>External vendor notices · review once &amp; acknowledge</span><span>${external.length} unreviewed</span></div>
           <div class="todo-list">${external.slice(0, 4).map((item) => renderRow(item, true)).join("")}</div>`
        : "";

      todoPanel.innerHTML = `
        <div class="panel-head">
          <span>Start here · Priority queue</span>
          <span class="meta">${actionable.length} fixable · ${external.length} vendor notice${external.length === 1 ? "" : "s"}</span>
        </div>
        ${actionableHtml}
        ${externalHtml}`;
    }
  }

  const shopifyGauges = shopifyComponentsOf(report)
    .map((comp) => {
      const kind = comp.kind || statusKind(comp.status);
      return `<div class="gauge ${escapeHtml(kind)}">
        <div class="gauge-head">
          <div class="gauge-name"><a href="https://www.shopifystatus.com" target="_blank" rel="noreferrer">Shopify</a><span title="${escapeHtml(
            comp.name
          )}">${escapeHtml(comp.sublabel || comp.name)}</span></div>
          <span class="gauge-state"><i class="dot ${escapeHtml(kind)}"></i>${escapeHtml(
            shopify.error || componentStatusLabel(comp.status)
          )}</span>
        </div>
        ${statusBars(comp.bars)}
      </div>`;
    })
    .join("");

  const platformGauges = platforms
    .map((platform) => {
      const kind = platform.kind || "medium";
      const regionLabel = platform.region ? shortRegionLabel(platform.region) : "";
      const metaHtml = regionLabel
        ? `<span class="gauge-region" title="${escapeHtml(platform.region)}">${escapeHtml(regionLabel)}</span>`
        : `<span>${escapeHtml(platform.sublabel || "status")}</span>`;
      const titleHtml = platform.statusUrl
        ? `<a href="${escapeHtml(platform.statusUrl)}" target="_blank" rel="noreferrer">${escapeHtml(platform.name)}</a>`
        : `<strong>${escapeHtml(platform.name)}</strong>`;
      return `<div class="gauge ${escapeHtml(kind)}">
        <div class="gauge-head">
          <div class="gauge-name">${titleHtml}${metaHtml}</div>
          <span class="gauge-state"><i class="dot ${escapeHtml(kind)}"></i>${escapeHtml(platform.label || "Unavailable")}</span>
        </div>
        ${statusBars(platform.bars)}
      </div>`;
    })
    .join("");

  document.getElementById("platforms-panel").innerHTML = `
    <div class="panel-head">
      <span>Platforms · 24h</span>
      <div class="panel-head-actions">
        <span class="meta">Hover bars for hour</span>
        <button type="button" class="panel-add-btn" data-open-platforms title="Add or configure platforms & regions" aria-label="Add or configure platforms">+</button>
      </div>
    </div>
    <div class="platforms-list">
      ${shopifyGauges}
      ${platformGauges}
    </div>`;

  renderTrendPanel(report);

  const rows = [...report.apps]
    .sort(
      (left, right) =>
        openFindings(right).filter((finding) => finding.severity === "high").length -
        openFindings(left).filter((finding) => finding.severity === "high").length
    )
    .slice(0, 6)
    .map((app) => {
      const highs = openFindings(app).filter((finding) => finding.severity === "high").length;
      const behind = openFindings(app).filter(isBehindFinding).length;
      return `<tr data-open-app="${escapeHtml(app.name)}" title="Inspect ${escapeHtml(app.name)}">
        <td>${escapeHtml(app.name)}</td>
        <td class="num ${highs ? "neg" : "pos"}">${highs}</td>
        <td class="num">${behind}</td>
      </tr>`;
    })
    .join("");
  document.getElementById("apps-panel").innerHTML = `
    <div class="panel-head"><span>Apps needing attention</span><a href="#apps/remix">View all ↗</a></div>
    <table class="mini-table">
      <thead><tr><th>App</th><th class="num">High</th><th class="num">Behind</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>`;

  document.getElementById("feed-panel").innerHTML = `
    <div class="panel-head"><span>Latest news</span><a href="#feed">Open feed ↗</a></div>
    <div class="list">${
      feedItems
        .slice(0, 5)
        .map((item) => {
          const external = /^https?:\/\//i.test(item.url || "");
          const href = external ? item.url : item.internalHref || "#feed";
          const attrs = external ? ` target="_blank" rel="noreferrer"` : "";
          return `<a class="list-item" href="${escapeHtml(href)}"${attrs}><div><strong>${escapeHtml(
            item.title
          )}</strong><span class="meta">${escapeHtml(item.source)} · ${escapeHtml(daysAgo(item.date))}</span></div></a>`;
        })
        .join("") || `<p class="meta">No recent news.</p>`
    }</div>`;

  renderIncidentPanel(report);
}

function renderIncidentPanel(report) {
  const panel = document.getElementById("incident-panel");
  if (!panel) return;
  const incidents = incidentsOf(report).sort((left, right) => right.incident.date.localeCompare(left.incident.date));
  const stackItems = affectedBreaches(report).sort((left, right) => right.date.localeCompare(left.date));
  const combined = [
    ...stackItems.map((breach) => ({
      title: breach.tech,
      sub: `${breach.title} · ${daysAgo(breach.date)}`,
      tag: "stack",
      topic: breach.tech,
    })),
    ...incidents.map(({ app, incident }) => ({
      title: app.name,
      sub: `${incident.title} · ${daysAgo(incident.date)}`,
      tag: "vendor",
      topic: incident.title,
    })),
  ];
  const paged = paginate(combined, "incidents", PAGE_SIZE);
  panel.innerHTML = `
    <div class="panel-head"><span>Active breaches</span><a href="#feed?cat=breach">Open feed ↗</a></div>
    <div class="list">${
      paged.items
        .map(
          (item) =>
            `<a class="list-item" href="#feed?cat=breach" data-open-feed-topic="${escapeHtml(item.topic)}"><div><strong>${escapeHtml(
              item.title
            )}</strong><span class="meta">${escapeHtml(item.sub)}</span></div>${badge(item.tag, "high")}</a>`
        )
        .join("") || `<p class="meta">No reported breaches.</p>`
    }</div>${pagerHtml("incidents", paged)}`;
}

function setFeedChipCounts(report) {
  const items = feedOf(report);
  const counts = { all: items.length, breach: 0, shopify: 0, runtime: 0, news: 0 };
  for (const item of items) {
    if (counts[item.category] !== undefined) counts[item.category] += 1;
  }
  document.querySelectorAll("#feed-filters .chip").forEach((chip) => {
    const key = chip.dataset.feedFilter;
    const label = chip.dataset.label || chip.textContent.replace(/\s*\d+$/, "");
    chip.dataset.label = label;
    chip.innerHTML = `${escapeHtml(label)}<span class="count">${counts[key] || 0}</span>`;
  });
}

function feedCategoryLabel(category) {
  return (
    {
      breach: "breach",
      shopify: "shopify",
      runtime: "node & stack",
      news: "security news",
    }[category] || category
  );
}

function renderFeed(report) {
  const root = document.getElementById("feed-list");
  root.innerHTML = "";
  const query = state.query.trim().toLowerCase();
  const items = feedOf(report)
    .filter((item) => state.feedFilter === "all" || item.category === state.feedFilter)
    .filter(
      (item) =>
        !query ||
        `${item.title} ${item.summary} ${item.source} ${item.category}`.toLowerCase().includes(query)
    );
  if (!items.length) {
    root.className = "stack";
    root.append(el(`<article class="card"><p class="meta">No feed items match that filter.</p></article>`));
    return;
  }
  root.className = "feed";
  const paged = paginate(items, "feed", PAGE_SIZE);
  for (const item of paged.items) {
    const external = /^https?:\/\//i.test(item.url || "");
    const titleHtml = external
      ? `<a href="${escapeHtml(item.url)}" target="_blank" rel="noreferrer">${escapeHtml(item.title)} ↗</a>`
      : `<a href="${escapeHtml(item.internalHref || "#feed")}">${escapeHtml(item.title)}</a>`;
    const sevKind = item.severity === "high" ? "high" : item.severity === "medium" ? "medium" : "low";
    const isNew = newIssueIds(report, "feed").has(feedIssueId(item));
    const internalLink =
      external && item.internalHref
        ? `<div class="feed-links"><a href="${escapeHtml(item.internalHref)}">View in dashboard →</a></div>`
        : "";
    root.append(
      el(`<article class="feed-item">
        <div class="meta feed-date">
          ${escapeHtml(formatDay(item.date))}
          <span>${escapeHtml(daysAgo(item.date))}</span>
        </div>
        <div>
          <div class="feed-meta-row">
            ${badge(feedCategoryLabel(item.category), sevKind)}
            <span class="source-tag">${escapeHtml(item.source)}</span>
            ${audienceTagHtml(item.audience)}
            ${newIssueBadge(isNew)}
          </div>
          <h3>${titleHtml}</h3>
          ${item.summary ? `<p class="clamp">${escapeHtml(item.summary)}</p>` : ""}
          ${internalLink}
        </div>
      </article>`)
    );
  }
  const pager = pagerHtml("feed", paged);
  if (pager) root.append(el(`<div style="padding:0 18px 12px">${pager}</div>`));
}

function renderActNow(report) {
  const flags = document.getElementById("act-now");
  const deadlines = document.getElementById("deadlines");
  flags.innerHTML = "";
  deadlines.innerHTML = "";
  const query = state.query.trim().toLowerCase();
  const filteredFlags = (report.actNow || []).filter(
    (item) => !query || `${item.name} ${item.reason} ${item.action}`.toLowerCase().includes(query)
  );
  const filteredDeadlines = deadlinesOf(report).filter(
    (item) => !query || `${item.title} ${item.detail} ${item.date} ${item.scope || ""}`.toLowerCase().includes(query)
  );
  if (!filteredFlags.length) {
    flags.append(el(`<article class="card"><p class="meta">${query ? "No store flags match." : "No store flags."}</p></article>`));
  }
  for (const item of filteredFlags) {
    const isNew = newIssueIds(report, "act-now").has(actNowIssueId(item));
    const ackId = flagAckId(item);
    const reviewed = isAcked(report, ackId);
    if (reviewed && !state.showReviewed) continue;
    flags.append(
      el(`<article class="card flag ${reviewed ? "reviewed" : ""}">
        <div class="row">${badge(reviewed ? "reviewed" : "store flag", reviewed ? "ok" : "high")}${newIssueBadge(isNew)}<span style="margin-left:auto">${ackButtonHtml([ackId], reviewed, item.name)}</span></div>
        <h3>${escapeHtml(item.name)}</h3>
        <p>${escapeHtml(item.reason)}</p>
        ${fixBlock({ steps: [item.action] }, "What to do")}
      </article>`)
    );
  }
  if (!flags.children.length) {
    flags.append(el(`<article class="card"><p class="meta">All store flags reviewed.</p></article>`));
  }
  if (!filteredDeadlines.length) {
    const emptyMsg = query
      ? "No deadlines match."
      : state.appMode === "public"
        ? "No public-app deadlines."
        : state.appMode === "both"
          ? "No upcoming deadlines."
          : "No custom-app deadlines.";
    deadlines.append(el(`<article class="card"><p class="meta">${emptyMsg}</p></article>`));
  }
  for (const item of filteredDeadlines) {
    const overdue = item.daysUntil < 0;
    const soon = item.daysUntil <= 21;
    const label = overdue ? "Overdue" : `${item.daysUntil} days`;
    const isNew = soon && newIssueIds(report, "act-now").has(deadlineIssueId(item));
    const hasLink = /^https?:\/\//i.test(item.source || "");
    const titleHtml = hasLink
      ? `<a href="${escapeHtml(item.source)}" target="_blank" rel="noreferrer">${escapeHtml(item.title)} ↗</a>`
      : escapeHtml(item.title);
    deadlines.append(
      el(`<article class="card deadline ${soon ? "soon" : ""}">
        <div class="row">${badge(label, overdue || soon ? "high" : "medium")}${audienceTagHtml(item.audience, {
          includeAll: true,
        })}<span class="meta">${escapeHtml(formatDay(item.date))}</span>${newIssueBadge(isNew)}</div>
        <h3>${titleHtml}</h3>
        <p class="meta">${escapeHtml(item.detail)}</p>
      </article>`)
    );
  }
}

function issueKind(finding) {
  if (/was not found/.test(finding.title)) return "missing";
  if (/no (?:package-lock|lockfile)/.test(finding.title)) return "lockfile";
  if (/ is behind$/.test(finding.title)) return "behind";
  if (/custom app-proxy HMAC/.test(finding.title)) return "hmac";
  if (/end-of-life/.test(finding.title)) return "node";
  if (/breached version/.test(finding.title)) return "breach";
  return "other";
}

function groupAppIssues(app) {
  const groups = [];
  const byKind = { missing: [], lockfile: [], behind: [], hmac: [], node: [], breach: [], other: [] };
  for (const finding of app.findings) byKind[issueKind(finding)].push(finding);

  if (byKind.missing.length) {
    groups.push(
      reviewIssue(byKind.missing, {
        severity: "high",
        title: "Repo not found",
        detail: byKind.missing.map((finding) => finding.title.replace(" was not found", "")).join(", "),
        fix: { steps: byKind.missing.map((finding) => `Check that ${finding.title.replace(" was not found", "")} exists under the GitHub folder.`) },
      })
    );
  }
  if (byKind.lockfile.length) {
    groups.push(
      reviewIssue(byKind.lockfile, {
        severity: "high",
        title: "No lockfile",
        detail: byKind.lockfile.map((finding) => finding.title.replace(/ has no (?:package-lock\.json|lockfile)$/, "")).join(", "),
        fix: {
          steps: byKind.lockfile.flatMap((finding) => finding.fix?.steps || []),
          command: byKind.lockfile[0]?.fix?.command,
        },
      })
    );
  }
  if (byKind.behind.length) {
    const repos = [...new Set(app.repos.filter((repo) => repo.packages.some((pkg) => pkg.behind)).map((repo) => repo.repo))];
    groups.push(
      reviewIssue(byKind.behind, {
        severity: byKind.behind.some((finding) => finding.severity === "high")
          ? "high"
          : byKind.behind.some((finding) => finding.severity === "medium")
            ? "medium"
            : "low",
        title: `${byKind.behind.length} package${byKind.behind.length > 1 ? "s" : ""} behind`,
        detail:
          appKind(app) === "extension"
            ? `Low priority in ${repos.join(", ")}. These packages belong to the Remix app shell.`
            : `Upgrade the behind packages in ${repos.join(", ")}.`,
        fix: {
          steps: [
            appKind(app) === "extension"
              ? "Leave this until you next change the embedded admin. Shopify-hosted theme extensions do not use these Remix packages."
              : "Upgrade each behind package to the patched version in the table above.",
            "If a package jumps a major version, read its changelog and test login, webhooks, and billing before deploying.",
            "Run npm ls @shopify/shopify-api afterwards to confirm no older nested copy remains.",
          ],
          command: app.repos
            .map((repo) => {
              const pkgs = repo.packages.filter((pkg) => pkg.behind && pkg.patched);
              if (!pkgs.length) return "";
              return `npm install ${pkgs.map((pkg) => `${pkg.name}@^${pkg.patched}`).join(" ")}`;
            })
            .filter(Boolean),
        },
      })
    );
  }
  if (byKind.hmac.length) {
    groups.push(
      reviewIssue(byKind.hmac, {
        severity: "high",
        title: "Custom app-proxy HMAC",
        detail: byKind.hmac.map((finding) => finding.title.replace(": custom app-proxy HMAC", "")).join(", "),
        fix: byKind.hmac[0].fix,
      })
    );
  }
  if (byKind.node.length) {
    groups.push(
      reviewIssue(byKind.node, {
        severity: appKind(app) === "extension" ? "low" : "medium",
        title: "Node is end-of-life",
        detail:
          appKind(app) === "extension"
            ? `${byKind.node.map((finding) => finding.title.replace(/: Node \d+ is end-of-life/, "")).join(", ")}. Low priority for theme extensions.`
            : byKind.node.map((finding) => finding.title.replace(/: Node \d+ is end-of-life/, "")).join(", "),
        fix: byKind.node[0].fix,
      })
    );
  }
  if (byKind.breach.length) {
    groups.push(
      reviewIssue(byKind.breach, {
        severity: "high",
        title: "Breached package or runtime",
        detail: byKind.breach.map((finding) => finding.title.replace(/: .* is on a breached version/, "")).join(", "),
        fix: byKind.breach[0].fix,
      })
    );
  }
  for (const finding of byKind.other) {
    groups.push(
      reviewIssue([finding], {
        severity: finding.severity,
        title: finding.title,
        detail: finding.detail,
        fix: finding.fix,
      })
    );
  }
  return groups.sort((left, right) => {
    const leftReviewed = left.severity === "ok" ? 1 : 0;
    const rightReviewed = right.severity === "ok" ? 1 : 0;
    if (leftReviewed !== rightReviewed) return leftReviewed - rightReviewed;
    return severityRank(left.sortSeverity || left.severity) - severityRank(right.sortSeverity || right.severity);
  });
}

function appMetaSummary(app) {
  const parts = [escapeHtml(kindLabel(appKind(app))), escapeHtml(app.host || "unknown")];
  let secretCount = 0;
  for (const repo of app.repos) {
    const av = repo.apiVersions;
    if (av) {
      const label =
        av.toml && av.code && av.toml !== av.code
          ? `API ${av.toml}/${av.code}`
          : `API ${av.oldest}`;
      const suffix = av.status === "sunset" ? " (sunset)" : av.status === "soon" ? ` (${av.daysUntilSunset}d)` : "";
      const cls =
        av.status === "current"
          ? ""
          : appKind(app) === "extension"
            ? ""
            : av.status === "sunset"
              ? "meta-high"
              : "meta-warn";
      parts.push(`<span class="${cls}">${escapeHtml(`${label}${suffix}`)}</span>`);
    }
    if (repo.node?.image) {
      const cls = repo.node.eol && appKind(app) !== "extension" ? "meta-warn" : "";
      parts.push(`<span class="${cls}">${escapeHtml(repo.node.image)}</span>`);
    }
    secretCount += (repo.hygiene?.secretIssues || []).length;
  }
  if (secretCount > 0) {
    parts.push(`<span class="meta-high">${secretCount} secret issue${secretCount > 1 ? "s" : ""}</span>`);
  } else {
    parts.push(`<span class="meta-ok">Secrets clean</span>`);
  }
  return `<div class="meta-row">${parts.join('<span class="sep">·</span>')}</div>`;
}

function packageTable(app, { collapseCurrent = true } = {}) {
  const allPkgs = app.repos.flatMap((repo) =>
    [...repo.packages, ...(repo.vite || [])].map((pkg) => ({ pkg, repo: repo.repo }))
  );
  if (!allPkgs.length) return `<p class="meta">No watched Shopify packages found.</p>`;
  const behindPkgs = allPkgs.filter((entry) => entry.pkg.behind);
  const currentCount = allPkgs.length - behindPkgs.length;
  const showAll = !collapseCurrent || state.pkgShowAll.has(app.name) || behindPkgs.length === 0;
  const shown = showAll ? allPkgs : behindPkgs;
  const rows = shown.map(({ pkg, repo }) => {
    const current = pkg.locked || pkg.declared || "unknown";
    const target = pkg.reference ? "Ref only" : pkg.behind ? pkg.patched : "Current";
    const sub = pkg.via ? `${repo} · via ${pkg.via}` : repo;
    return `<tr class="${pkg.behind ? "behind" : ""}">
      <td>${escapeHtml(shortPackage(pkg.name))}<span class="meta">${escapeHtml(sub)}</span></td>
      <td>${escapeHtml(current)}</td>
      <td>${escapeHtml(target)}</td>
    </tr>`;
  });
  const toggleBtn =
    collapseCurrent && behindPkgs.length > 0 && currentCount > 0
      ? `<button type="button" class="pkg-toggle-btn" data-pkg-toggle="${escapeHtml(app.name)}">${
          showAll ? `Hide ${currentCount} current package${currentCount === 1 ? "" : "s"}` : `Show ${currentCount} current package${currentCount === 1 ? "" : "s"}`
        }</button>`
      : "";
  return `<table class="pkg-table">
    <thead><tr><th>Package</th><th>Installed</th><th>Need</th></tr></thead>
    <tbody>${rows.join("")}</tbody>
  </table>${toggleBtn}`;
}

function scopesBlock(app) {
  const allScopes = [];
  const sensitiveSet = new Set();
  for (const repo of app.repos) {
    for (const s of repo.hygiene?.scopes || []) {
      if (!allScopes.includes(s)) allScopes.push(s);
    }
    for (const s of repo.hygiene?.sensitiveScopes || []) sensitiveSet.add(s);
  }
  if (!allScopes.length) return "";
  return `<details class="hygiene-box">
    <summary>
      <span>Access scopes (${allScopes.length}${sensitiveSet.size ? ` · ${sensitiveSet.size} sensitive` : ""})</span>
      <span class="meta">Inspect ▾</span>
    </summary>
    <div class="scope-list">${allScopes
      .map((scope) => {
        const cls = scope === "write_script_tags" ? "danger" : sensitiveSet.has(scope) ? "sensitive" : "";
        return `<span class="scope-chip ${cls}">${escapeHtml(scope)}</span>`;
      })
      .join("")}</div>
  </details>`;
}

function cveBlock(app) {
  const items = app.repos.flatMap((repo) =>
    (repo.cves || [])
      .filter(
        () =>
          state.showReviewed ||
          openFindings(app).some((finding) => finding.title.startsWith(`${repo.repo}: `) && / dependency CVEs?$/.test(finding.title))
      )
      .map((cve) => ({ ...cve, repo: repo.repo }))
  );
  if (!items.length) return "";
  const highCount = items.filter((item) => item.severity === "critical" || item.severity === "high").length;
  const rows = items
    .slice(0, 15)
    .map((item) => {
      const tone = item.severity === "critical" || item.severity === "high" ? "high" : item.severity === "medium" ? "medium" : "low";
      const idLabel = item.cve || item.id;
      const fixText = item.fixed ? ` · fix ${item.fixed}` : "";
      const devText = item.dev ? " · dev" : "";
      return `<div class="cve-row">
        ${badge(item.severity, tone)}
        <div>
          <p><span class="cve-pkg">${escapeHtml(item.package)}@${escapeHtml(item.installed)}</span> <a href="${escapeHtml(
            item.url
          )}" target="_blank" rel="noreferrer">${escapeHtml(idLabel)} ↗</a><span class="meta">${escapeHtml(fixText)}${escapeHtml(devText)} · ${escapeHtml(
        item.repo
      )}</span></p>
          <p class="meta">${escapeHtml(item.summary)}</p>
        </div>
      </div>`;
    })
    .join("");
  const extra = items.length > 15 ? `<p class="meta" style="margin-top:8px">+${items.length - 15} more in <a href="#hits/shopify">Advisories →</a></p>` : "";
  return `<details class="hygiene-box">
    <summary>
      <span>Dependency CVEs via OSV (${items.length}${highCount ? ` · ${highCount} high/crit` : ""})</span>
      <span class="meta">Show ▾</span>
    </summary>
    <div class="cve-list">${rows}</div>${extra}
  </details>`;
}

function openAppDrawer(appName) {
  if (!state.report) return;
  const app = state.report.apps.find((item) => item.name === appName);
  if (!app) return;
  state.drawerApp = app.name;
  renderAppDrawer(state.report);
  const drawer = document.getElementById("app-drawer");
  const backdrop = document.getElementById("drawer-backdrop");
  if (drawer) {
    drawer.classList.add("open");
    drawer.setAttribute("aria-hidden", "false");
  }
  if (backdrop) backdrop.hidden = false;
  document.getElementById("drawer-close")?.focus();
}

function closeAppDrawer() {
  state.drawerApp = null;
  const drawer = document.getElementById("app-drawer");
  const backdrop = document.getElementById("drawer-backdrop");
  if (drawer) {
    drawer.classList.remove("open");
    drawer.setAttribute("aria-hidden", "true");
  }
  if (backdrop) backdrop.hidden = true;
}

function appDistribution(app) {
  return app?.distribution === "public" ? "public" : "custom";
}

function appDistributionLabel(dist) {
  return dist === "public" ? "Public" : "Custom";
}

function appDistributionBadge(app) {
  const dist = appDistribution(app);
  return `<span class="audience-tag ${dist}">${appDistributionLabel(dist)}</span>`;
}

function renderAppDrawer(report) {
  if (!state.drawerApp) return;
  const app = report.apps.find((item) => item.name === state.drawerApp);
  if (!app) {
    closeAppDrawer();
    return;
  }
  const titleEl = document.getElementById("drawer-title");
  const subEl = document.getElementById("drawer-sub");
  const bodyEl = document.getElementById("drawer-body");
  const refreshBtn = document.getElementById("drawer-refresh");
  if (!bodyEl) return;

  const highCount = openFindings(app).filter((f) => f.severity === "high").length;
  const medCount = openFindings(app).filter((f) => f.severity === "medium").length;
  if (titleEl) titleEl.textContent = app.name;
  if (refreshBtn) {
    refreshBtn.dataset.refreshApp = app.name;
    refreshBtn.title = `Rescan ${app.name} only`;
    refreshBtn.setAttribute("aria-label", `Rescan ${app.name}`);
    const spinning = refreshingApps.has(app.name);
    refreshBtn.disabled = spinning;
    refreshBtn.classList.toggle("is-spinning", spinning);
  }
  if (subEl) {
    subEl.textContent = `${kindLabel(appKind(app))} · ${appDistributionLabel(appDistribution(app))} · ${app.host || "unknown"} · ${
      highCount ? `${highCount} high` : medCount ? `${medCount} medium` : "Healthy"
    }`;
  }

  const allIssues = groupAppIssues(app);
  const visibleIssues = state.showReviewed ? allIssues : allIssues.filter((issue) => !issue.reviewed);
  const newFindings = newIssueIds(report, "apps");
  const issueHtml = visibleIssues
    .map((issue) => {
      const isNew = (issue.checks || []).some((check) =>
        (check.ids || [check.id]).some((id) => newFindings.has(findingIssueId(app, { id })))
      );
      return `<div class="issue ${issue.reviewed ? "reviewed" : ""} ${issue.checks?.length ? "has-ack" : ""} ${
        isNew ? "has-new" : ""
      }">${badge(issue.reviewed ? "reviewed" : issue.severity, issue.reviewed ? "ok" : issue.severity)}<div><p>${escapeHtml(
        issue.title
      )}</p><p class="meta">${escapeHtml(issue.detail)}</p>${fixBlock(issue.fix)}</div>${newIssueBadge(isNew)}${issueAck(
        issue.checks
      )}</div>`;
    })
    .join("");

  const reviewedHidden = allIssues.length - visibleIssues.length;
  bodyEl.innerHTML = `
    <div class="drawer-section">
      ${appMetaSummary(app)}
      <div class="chips">${(app.surfaces || []).map((surface) => `<span class="surface">${escapeHtml(surface)}</span>`).join("")}</div>
    </div>
    <div class="drawer-section">
      <h4>Issues (${visibleIssues.length}${reviewedHidden ? ` · ${reviewedHidden} reviewed hidden` : ""})</h4>
      <div class="issues">${issueHtml || "<p class='meta'>No open issues.</p>"}</div>
    </div>
    <div class="drawer-section">
      <h4>Watched Shopify packages</h4>
      ${packageTable(app, { collapseCurrent: true })}
    </div>
    ${scopesBlock(app) || cveBlock(app) ? `<div class="drawer-section"><h4>Hygiene &amp; CVEs</h4>${scopesBlock(app)}${cveBlock(app)}</div>` : ""}
  `;
}

function setAppSeverityChipCounts(report) {
  const query = state.query.trim().toLowerCase();
  const activeKind = state.appTab === "extension" ? "extension" : "remix";
  const counts = { all: 0, high: 0, medium: 0, low: 0 };
  for (const app of report.apps || []) {
    if (appKind(app) !== activeKind) continue;
    if (query && !app.name.toLowerCase().includes(query) && !app.repos.some((repo) => repo.repo.toLowerCase().includes(query))) {
      continue;
    }
    for (const issue of groupAppIssues(app)) {
      if (issue.reviewed && !state.showReviewed) continue;
      counts.all += 1;
      const bucket = issueSeverity(issue);
      if (counts[bucket] !== undefined) counts[bucket] += 1;
    }
  }
  document.querySelectorAll("#app-severity-filters .chip").forEach((chip) => {
    const key = chip.dataset.appSeverity;
    const label = chip.dataset.label || chip.textContent.replace(/\s*\d+$/, "");
    chip.dataset.label = label;
    chip.innerHTML = `${escapeHtml(label)}<span class="count">${counts[key] || 0}</span>`;
    chip.classList.toggle("active", key === state.appSeverity);
  });
}

function renderApps(report, { preserveOrder = false } = {}) {
  const root = document.getElementById("apps");
  root.innerHTML = "";
  const query = state.query.trim().toLowerCase();
  const activeKind = state.appTab === "extension" ? "extension" : "remix";
  const severity = state.appSeverity || "all";
  const allMatching = [...report.apps].filter(
    (app) => !query || app.name.toLowerCase().includes(query) || app.repos.some((repo) => repo.repo.toLowerCase().includes(query))
  );
  const groupApps = allMatching.filter((app) => appKind(app) === activeKind);
  if (preserveOrder && state.appOrder.length) {
    const rank = new Map(state.appOrder.map((name, index) => [name, index]));
    groupApps.sort((left, right) => (rank.get(left.name) ?? 999) - (rank.get(right.name) ?? 999));
  } else {
    groupApps.sort(
      (left, right) =>
        openFindings(right).filter((finding) => finding.severity === "high").length -
        openFindings(left).filter((finding) => finding.severity === "high").length
    );
  }
  state.appOrder = groupApps.map((app) => app.name);
  setAppSeverityChipCounts(report);

  if (!groupApps.length) {
    const otherKind = activeKind === "remix" ? "extension" : "remix";
    const otherCount = allMatching.filter((app) => appKind(app) === otherKind).length;
    const otherHref = otherKind === "extension" ? "#apps/extensions" : "#apps/remix";
    const otherLabel = otherKind === "extension" ? "Extension apps" : "Remix / Node apps";
    const hint = otherCount ? ` ${otherCount} match${otherCount === 1 ? "" : "es"} in <a href="${otherHref}">${otherLabel} →</a>` : "";
    root.append(el(`<article class="card"><p class="meta">No apps match in this section.${hint}</p></article>`));
    return;
  }

  const visible = [];
  for (const app of groupApps) {
    const allIssues = groupAppIssues(app);
    const baseIssues = state.showReviewed ? allIssues : allIssues.filter((issue) => !issue.reviewed);
    const shown =
      severity === "all"
        ? baseIssues
        : baseIssues.filter((issue) => issueMatchesSeverity(issue, severity));
    if (severity !== "all" && !shown.length) continue;
    visible.push({ app, issues: shown, allIssues });
  }

  if (!visible.length) {
    root.append(el(`<article class="card"><p class="meta">No ${escapeHtml(severity)} issues in this section.</p></article>`));
    return;
  }

  root.append(el(`<div class="app-grid"></div>`));
  const grid = root.lastElementChild;
  for (const { app, issues, allIssues } of visible) {
    const highCount = openFindings(app).filter((f) => f.severity === "high").length;
    const medCount = openFindings(app).filter((f) => f.severity === "medium").length;
    const behindCount = app.repos.reduce((sum, repo) => sum + repo.packages.filter((p) => p.behind).length, 0);
    const cveCount = app.repos.reduce((sum, repo) => sum + (repo.cves || []).length, 0);
    const scopeCount = new Set(app.repos.flatMap((repo) => repo.hygiene?.scopes || [])).size;
    const reviewedCount = allIssues.filter((i) => i.reviewed).length;
    const statusBadge = highCount
      ? badge(`${highCount} high`, "high")
      : medCount
        ? badge(`${medCount} med`, "medium")
        : badge("Healthy", "ok");

    const previewHtml = issues.length
      ? `<div class="app-preview">${issues
          .slice(0, 2)
          .map(
            (issue) =>
              `<div class="app-preview-item">${badge(issue.reviewed ? "reviewed" : issue.severity, issue.reviewed ? "ok" : issue.severity)}<span>${escapeHtml(
                issue.title
              )}</span></div>`
          )
          .join("")}${issues.length > 2 ? `<span class="meta">+${issues.length - 2} more issue${issues.length - 2 === 1 ? "" : "s"}</span>` : ""}</div>`
      : `<p class="meta">No open issues.</p>`;

    const isSpinning = refreshingApps.has(app.name);
    grid.append(
      el(`<article class="card app-card compact" data-open-app="${escapeHtml(app.name)}" tabindex="0" role="button" aria-label="Inspect ${escapeHtml(app.name)}">
        <div class="app-head">
          <div>
            <h3>${escapeHtml(app.name)}</h3>
            ${appMetaSummary(app)}
          </div>
          <div class="head-badges">
            ${appDistributionBadge(app)}
            ${statusBadge}
            <button type="button" class="icon-btn app-refresh-btn ${isSpinning ? "is-spinning" : ""}" data-refresh-app="${escapeHtml(
              app.name
            )}" title="Rescan ${escapeHtml(app.name)} only" aria-label="Rescan ${escapeHtml(app.name)}" ${
              isSpinning ? "disabled" : ""
            }>
              <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M21 12a9 9 0 1 1-2.64-6.36" />
                <path d="M21 3v6h-6" />
              </svg>
            </button>
          </div>
        </div>
        <div class="app-stats">
          <span class="${behindCount ? "stat-high" : ""}"><strong>${behindCount}</strong>pkg${behindCount === 1 ? "" : "s"} behind</span>
          <span class="${cveCount ? "stat-med" : ""}"><strong>${cveCount}</strong>CVE${cveCount === 1 ? "" : "s"}</span>
          <span><strong>${scopeCount}</strong>scope${scopeCount === 1 ? "" : "s"}</span>
          ${reviewedCount ? `<span><strong>${reviewedCount}</strong>reviewed</span>` : ""}
        </div>
        ${previewHtml}
        <div class="app-foot">
          <span>${escapeHtml((app.surfaces || []).slice(0, 3).join(" · "))}</span>
          <button type="button" class="app-open-btn" data-open-app="${escapeHtml(app.name)}">Inspect details →</button>
        </div>
      </article>`)
    );
  }
}

function hitsSeverityItems(report) {
  const filter = state.hitsFilter || "all";
  const includeReviewed = state.showReviewed;
  const items = [];
  if (filter === "all" || filter === "deps") {
    for (const cve of openDependencyCves(report, state.hitsTab, { includeReviewed })) {
      items.push({ severity: severityBucket(cve.severity) });
    }
  }
  if (filter === "all" || filter === "sdk") {
    const seen = new Set();
    for (const hit of openHits(report, state.hitsTab, { includeReviewed })) {
      if (seen.has(hit.advisory.id)) continue;
      seen.add(hit.advisory.id);
      items.push({ severity: severityBucket(hit.advisory.severity) });
    }
  }
  return items;
}

function setHitsChipCounts(report) {
  const includeReviewed = state.showReviewed;
  const hits = openHits(report, state.hitsTab, { includeReviewed });
  const sdkGroups = new Set(hits.map((hit) => hit.advisory.id)).size;
  const depCount = openDependencyCves(report, state.hitsTab, { includeReviewed }).length;
  const counts = {
    all: sdkGroups + depCount,
    sdk: sdkGroups,
    deps: depCount,
  };
  document.querySelectorAll("#hits-filters .chip").forEach((chip) => {
    const key = chip.dataset.hitsFilter;
    const label = chip.dataset.label || chip.textContent.replace(/\s*\d+$/, "");
    chip.dataset.label = label;
    chip.innerHTML = `${escapeHtml(label)}<span class="count">${counts[key] || 0}</span>`;
  });
  const severityCounts = { all: 0, high: 0, medium: 0, low: 0 };
  for (const item of hitsSeverityItems(report)) {
    severityCounts.all += 1;
    severityCounts[item.severity] += 1;
  }
  document.querySelectorAll("#hits-severity-filters .chip").forEach((chip) => {
    const key = chip.dataset.hitsSeverity;
    const label = chip.dataset.label || chip.textContent.replace(/\s*\d+$/, "");
    chip.dataset.label = label;
    chip.innerHTML = `${escapeHtml(label)}<span class="count">${severityCounts[key] || 0}</span>`;
    chip.classList.toggle("active", key === (state.hitsSeverity || "all"));
  });
  document.querySelectorAll("#hits-subnav .chip").forEach((chip) => {
    const tab = chip.dataset.hitsTab;
    const label = chip.dataset.label || chip.textContent.replace(/\s*\d+$/, "");
    chip.dataset.label = label;
    const count = uniqueAdvisoryCount(report, tab);
    chip.innerHTML = `${escapeHtml(label)}<span class="count">${count}</span>`;
  });
}

function hitTone(severity) {
  return severity === "critical" || severity === "high" ? "high" : severity === "medium" ? "medium" : "low";
}

function appAdvisoryItems(report, app, { ignoreSeverity = false } = {}) {
  const filter = state.hitsFilter || "all";
  const severity = ignoreSeverity ? "all" : state.hitsSeverity || "all";
  const showSdk = filter === "all" || filter === "sdk";
  const showDeps = filter === "all" || filter === "deps";
  const includeReviewed = state.showReviewed;
  const matchesSeverity = (value) => severity === "all" || severityBucket(value) === severity;
  const items = [];

  if (showSdk) {
    const grouped = new Map();
    for (const hit of openHits(report, state.hitsTab, { includeReviewed })) {
      if (hit.app !== app.name) continue;
      const key = hit.advisory.id;
      if (!grouped.has(key)) grouped.set(key, { advisory: hit.advisory, hits: [] });
      grouped.get(key).hits.push(hit);
    }
    for (const group of grouped.values()) {
      if (!matchesSeverity(group.advisory.severity)) continue;
      const findings = group.hits.flatMap((hit) =>
        findMatchingFindings(report, app.name, (f) => f.title === `${hit.repo}: ${hit.package} is behind`)
      );
      const ackIds = [...new Set(findings.map((f) => f.id).filter(Boolean))];
      const reviewed = findings.length > 0 && findings.every((f) => f.acknowledged);
      const repos = group.hits.map((hit) => `${hit.repo} · ${shortPackage(hit.package)} ${hit.installed}`).join(" · ");
      items.push({
        type: "sdk",
        advisoryId: group.advisory.id,
        severity: group.advisory.severity || "unknown",
        reviewed,
        ackIds,
        title: group.advisory.summary,
        detail: `${group.advisory.id}${group.advisory.cve ? ` · ${group.advisory.cve}` : " · no CVE"} · ${repos}`,
        url: group.advisory.url,
        linkLabel: "Read the advisory ↗",
        search: `${group.advisory.summary} ${group.advisory.id} ${group.advisory.cve || ""} ${repos}`,
      });
    }
  }

  if (showDeps) {
    for (const cve of openDependencyCves(report, state.hitsTab, { includeReviewed })) {
      const repos = (cve.repos || []).filter((entry) => entry.app === app.name);
      if (!repos.length || !matchesSeverity(cve.severity)) continue;
      const findings = repos.flatMap((entry) => repoCveFindings(report, app.name, entry.repo));
      const ackIds = [...new Set(findings.map((f) => f.id).filter(Boolean))];
      const reviewed = findings.length > 0 && findings.every((f) => f.acknowledged);
      const repoText = repos
        .map((entry) => `${entry.repo} · ${cve.package}@${entry.installed}${cve.fixed ? ` · fix ${cve.fixed}` : ""}${entry.dev ? " · dev" : ""}`)
        .join(" · ");
      items.push({
        type: "deps",
        cveId: cve.id,
        package: cve.package,
        fixed: cve.fixed || null,
        repos,
        severity: cve.severity,
        reviewed,
        ackIds,
        title: `${cve.package}: ${cve.summary}`,
        detail: `${cve.id}${cve.cve ? ` · ${cve.cve}` : ""}${cve.fixed ? ` · Fixed in ${cve.fixed}` : ""} · ${repoText}`,
        url: cve.url,
        linkLabel: "View on OSV / Advisory ↗",
        search: `${cve.package} ${cve.summary} ${cve.id} ${cve.cve || ""} ${repoText}`,
      });
    }
  }

  return items.sort((left, right) => {
    if (left.reviewed !== right.reviewed) return left.reviewed ? 1 : -1;
    return severityRank(left.severity) - severityRank(right.severity);
  });
}

function sdkAdvisoryFix(report, app, items) {
  if (!items.length) return null;
  const ids = new Set(items.map((item) => item.advisoryId));
  const hits = openHits(report, state.hitsTab, { includeReviewed: true }).filter(
    (hit) => hit.app === app.name && ids.has(hit.advisory.id)
  );
  const byRepo = new Map();
  for (const hit of hits) {
    const vuln = (hit.advisory.vulnerabilities || []).find((entry) => !entry.package || entry.package === hit.package);
    const target = patchedTarget(hit.installed, vuln?.patched, report.patched?.[hit.package]);
    if (!target) continue;
    if (!byRepo.has(hit.repo)) byRepo.set(hit.repo, new Map());
    const pkgs = byRepo.get(hit.repo);
    pkgs.set(hit.package, higherVersion(pkgs.get(hit.package), target));
  }
  const commands = installCommands(byRepo);
  const repos = [...byRepo.keys()];
  return {
    steps: [
      repos.length > 1
        ? repos.map((repo, index) => `Run command ${index + 1} in ${repo}.`).join(" ")
        : `Upgrade the affected Shopify SDK packages in ${repos[0] || app.name}.`,
      "If a package jumps a major version, read its changelog and test login, webhooks, and billing before deploying.",
      "Run npm ls @shopify/shopify-api afterwards to confirm no older nested copy remains.",
    ],
    command: commands.length ? commands : "npm install",
  };
}

function depAdvisoryFix(app, items) {
  if (!items.length) return null;
  const byRepo = new Map();
  let missingFix = false;
  for (const item of items) {
    for (const entry of item.repos || []) {
      if (!item.fixed) {
        missingFix = true;
        continue;
      }
      if (!byRepo.has(entry.repo)) byRepo.set(entry.repo, new Map());
      const pkgs = byRepo.get(entry.repo);
      pkgs.set(item.package, higherVersion(pkgs.get(item.package), item.fixed));
    }
  }
  const commands = installCommands(byRepo);
  if (!commands.length && missingFix) commands.push("npm audit fix");
  const repos = [...byRepo.keys()];
  return {
    steps: [
      repos.length > 1
        ? repos.map((repo, index) => `Run command ${index + 1} in ${repo}.`).join(" ")
        : `Upgrade the affected packages in ${repos[0] || app.name} and regenerate the lockfile.`,
      "If a package jumps a major version, read its changelog and test the app before deploying.",
      "Run npm audit after upgrading to confirm the listed CVEs are gone.",
    ],
    command: commands.length ? commands : "npm audit fix",
  };
}

function advisoryIssueIsNew(report, app, item) {
  const fresh = newIssueIds(report, "hits");
  if (item.type === "sdk") {
    return openHits(report).some(
      (hit) => hit.app === app.name && hit.advisory?.id === item.advisoryId && fresh.has(sdkHitIssueId(hit))
    );
  }
  return fresh.has(cveIssueId({ id: item.cveId, package: item.package }));
}

function renderAdvisoryIssues(report, app, items) {
  return items
    .map((item) => {
      const isNew = advisoryIssueIsNew(report, app, item);
      const ackHtml = ackButtonHtml(item.ackIds, item.reviewed, item.title);
      return `<div class="issue ${item.reviewed ? "reviewed" : ""} ${ackHtml ? "has-ack" : ""} ${isNew ? "has-new" : ""}">${badge(
        item.reviewed ? "reviewed" : item.severity,
        item.reviewed ? "ok" : hitTone(item.severity)
      )}<div><p>${escapeHtml(item.title)}</p><p class="meta">${escapeHtml(item.detail)}</p>${
        item.url
          ? `<p><a href="${escapeHtml(item.url)}" target="_blank" rel="noreferrer">${escapeHtml(item.linkLabel)}</a></p>`
          : ""
      }</div>${newIssueBadge(isNew)}${ackHtml ? `<div class="issue-ack">${ackHtml}</div>` : ""}</div>`;
    })
    .join("");
}

function renderHits(report) {
  const root = document.getElementById("hits");
  root.innerHTML = "";
  const filter = state.hitsFilter || "all";
  const showSdk = filter === "all" || filter === "sdk";
  const showDeps = filter === "all" || filter === "deps";
  const query = state.query.trim().toLowerCase();

  if (showSdk && report.advisoryError) {
    root.append(el(`<article class="card"><p>Advisory lookup failed: ${escapeHtml(report.advisoryError)}</p></article>`));
  }
  if (showDeps && report.dependencyCveError) {
    root.append(el(`<article class="card"><p>OSV.dev dependency CVE lookup failed: ${escapeHtml(report.dependencyCveError)}</p></article>`));
  }

  const cards = [];
  for (const app of report.apps || []) {
    const items = appAdvisoryItems(report, app);
    if (!items.length) continue;
    const appMatch =
      !query ||
      app.name.toLowerCase().includes(query) ||
      app.repos.some((repo) => repo.repo.toLowerCase().includes(query));
    const shown = appMatch ? items : items.filter((item) => item.search.toLowerCase().includes(query));
    if (!shown.length) continue;
    const fixItems = appAdvisoryItems(report, app, { ignoreSeverity: true });
    const shownFixes = appMatch ? fixItems : fixItems.filter((item) => item.search.toLowerCase().includes(query));
    cards.push({ app, items: shown, fixItems: shownFixes });
  }

  cards.sort((left, right) => {
    const leftHigh = left.items.filter((item) => !item.reviewed && hitTone(item.severity) === "high").length;
    const rightHigh = right.items.filter((item) => !item.reviewed && hitTone(item.severity) === "high").length;
    return rightHigh - leftHigh || right.items.length - left.items.length || left.app.name.localeCompare(right.app.name);
  });

  if (!cards.length) {
    root.append(
      el(
        `<article class="card"><p class="meta">No ${
          state.hitsTab === "server" ? "proxy / server" : "Shopify app"
        } advisories or CVEs match this filter.</p></article>`
      )
    );
    return;
  }

  root.append(el(`<div class="app-grid"></div>`));
  const grid = root.lastElementChild;
  for (const { app, items, fixItems } of cards) {
    const openItems = items.filter((item) => !item.reviewed);
    const highCount = openItems.filter((item) => hitTone(item.severity) === "high").length;
    const sdkItems = items.filter((item) => item.type === "sdk");
    const depItems = items.filter((item) => item.type === "deps");
    const sdkFixes = (fixItems || items).filter((item) => item.type === "sdk");
    const depFixes = (fixItems || items).filter((item) => item.type === "deps");
    const typeHtml = [
      sdkItems.length
        ? `<div class="advisory-type">${fixBlock(sdkAdvisoryFix(report, app, sdkFixes))}<div class="issues">${renderAdvisoryIssues(
            report,
            app,
            sdkItems
          )}</div></div>`
        : "",
      depItems.length
        ? `<div class="advisory-type">${fixBlock(depAdvisoryFix(app, depFixes))}<div class="issues">${renderAdvisoryIssues(
            report,
            app,
            depItems
          )}</div></div>`
        : "",
    ].join("");
    grid.append(
      el(`<article class="card app-card">
        <div class="app-head">
          <div>
            <h3>${escapeHtml(app.name)}</h3>
            <div class="meta-row"><span>${escapeHtml(kindLabel(appKind(app)))}</span><span class="sep">·</span><span>${escapeHtml(
              app.host || "unknown"
            )}</span><span class="sep">·</span><span>${items.length} advisor${items.length === 1 ? "y" : "ies"}</span></div>
          </div>
          <div class="head-badges">
            ${badge(highCount ? `${highCount} high` : openItems.length ? `${openItems.length} open` : "Reviewed", highCount ? "high" : openItems.length ? "medium" : "ok")}
          </div>
        </div>
        ${typeHtml}
      </article>`)
    );
  }
}

function breachKind(item) {
  if (item.affected) return "high";
  if (item.installed) return "ok";
  return "medium";
}

function breachBadge(item) {
  if (item.affected) return badge("affects you", "high");
  if (item.reviewed) return badge("reviewed", "ok");
  return badge("patched here", "ok");
}

function setBreachChipCounts(report) {
  const items = openBreaches(report);
  const counts = {
    all: items.length,
    affected: items.filter((item) => item.affected).length,
  };
  document.querySelectorAll("#breach-filters .chip").forEach((chip) => {
    const key = chip.dataset.breachFilter;
    const label = chip.dataset.label || chip.textContent.replace(/\s*\d+$/, "");
    chip.dataset.label = label;
    chip.innerHTML = `${escapeHtml(label)}<span class="count">${counts[key] || 0}</span>`;
  });
}

function renderBreached(report) {
  const root = document.getElementById("breached");
  root.innerHTML = "";
  const query = state.query.trim().toLowerCase();
  const items = openBreaches(report)
    .filter((item) => {
      if (state.breachFilter === "affected") return item.affected || (state.showReviewed && item.reviewed);
      return state.showReviewed || !item.reviewed;
    })
    .filter(
      (item) =>
        !query ||
        `${item.tech} ${item.title} ${item.summary} ${item.cve || ""} ${(item.hits || []).map((h) => `${h.app} ${h.repo} ${h.package}`).join(" ")}`
          .toLowerCase()
          .includes(query)
    )
    .sort((left, right) => {
      if (left.affected !== right.affected) return left.affected ? -1 : 1;
      return right.date.localeCompare(left.date);
    });
  if (!items.length) {
    root.append(
      el(`<article class="card"><p class="meta">${
        query
          ? "No breached packages match your search."
          : state.breachFilter === "affected"
            ? "No breached package in your stack currently matches an affected version."
            : "No malware or CISA exploited packages currently match versions in your repos."
      }</p></article>`)
    );
    return;
  }
  for (const item of items) {
    const tone = item.affected ? "breach" : "breach patched";
    const isNew = newIssueIds(report, "breached").has(breachIssueId(item));
    const sources = (item.sources || [])
      .map((source) => `<a href="${escapeHtml(source.url)}" target="_blank" rel="noreferrer">${escapeHtml(source.label)} ↗</a>`)
      .join("");
    const ackHtml = item.ackIds?.length ? ackButtonHtml(item.ackIds, item.reviewed, item.tech) : "";
    const rows = (item.hits || [])
      .map((hit) => {
        const via = hit.via ? ` via ${hit.via}` : "";
        const need = hit.via
          ? " · ref only"
          : hit.reviewed
            ? " · reviewed"
            : hit.affected && hit.need
              ? ` · need ${hit.need}`
              : hit.affected
                ? " · affected"
                : " · ok";
        return `<div class="${hit.affected ? "affected" : ""}"><span>${escapeHtml(hit.app)} <span class="meta">(${escapeHtml(
          kindLabel(hit.kind)
        )})</span></span><span class="meta">${escapeHtml(hit.repo)} · ${escapeHtml(hit.package)} ${escapeHtml(
          hit.installed
        )}${escapeHtml(via)}${escapeHtml(need)}</span></div>`;
      })
      .join("");
    root.append(
      el(`<article class="card ${tone}">
        <div class="row">
          ${breachBadge(item)}
          ${badge(item.kind.replace("-", " "), breachKind(item))}
          <span class="meta">${escapeHtml(formatDay(item.date))} · ${escapeHtml(daysAgo(item.date))}</span>
          ${newIssueBadge(isNew)}
          ${ackHtml ? `<span style="margin-left:auto">${ackHtml}</span>` : ""}
        </div>
        <h3>${escapeHtml(item.tech)}</h3>
        <p class="incident-title">${escapeHtml(item.title)}</p>
        <p>${escapeHtml(item.summary)}</p>
        <p class="meta">${escapeHtml(item.whyShopify || "")}</p>
        <p class="meta breach-status"><strong>Status:</strong> ${escapeHtml(item.status)}${
          item.cve ? ` · ${escapeHtml(item.cve)}` : ""
        }</p>
        ${rows ? `<div class="match-list">${rows}</div>` : ""}
        ${fixBlock({ steps: item.actions }, "What to do")}
        <div class="sources">${sources}</div>
      </article>`)
    );
  }
  root.querySelector(".breach details")?.setAttribute("open", "");
}

function renderIncidents(report) {
  const root = document.getElementById("incidents");
  root.innerHTML = "";
  const incidents = incidentsOf(report)
    .filter(({ app }) => state.showReviewed || !isAcked(report, vendorAckId(app.vendor || app.name)))
    .sort((left, right) => right.incident.date.localeCompare(left.incident.date));
  if (!incidents.length) {
    const total = incidentsOf(report).length;
    root.append(
      el(
        `<article class="card"><p class="meta">${
          total
            ? `All ${total} vendor notice${total === 1 ? "" : "s"} acknowledged. Toggle "Show reviewed" below to view them.`
            : "No reported breaches for your installed third-party apps."
        }</p></article>`
      )
    );
    return;
  }
  for (const { app, incident } of incidents) {
    const sources = (incident.sources || [])
      .map((source) => `<a href="${escapeHtml(source.url)}" target="_blank" rel="noreferrer">${escapeHtml(source.label)} ↗</a>`)
      .join("");
    const isNew = newIssueIds(report, "third-party").has(incidentIssueId(app, incident));
    const ackId = vendorAckId(app.vendor || app.name);
    const reviewed = isAcked(report, ackId);
    root.append(
      el(`<article class="card breach ${reviewed ? "patched" : ""}">
        <div class="row">${badge(reviewed ? "reviewed" : "breach", reviewed ? "ok" : "high")}<span class="meta">${escapeHtml(formatDay(incident.date))} · ${escapeHtml(
          daysAgo(incident.date)
        )}</span>${newIssueBadge(isNew)}<span style="margin-left:auto">${ackButtonHtml([ackId], reviewed, app.vendor || app.name)}</span></div>
        <h3>${escapeHtml(app.name)} <span class="vendor">by ${escapeHtml(app.vendor)}</span></h3>
        <p class="incident-title">${escapeHtml(incident.title)}</p>
        <p>${escapeHtml(incident.summary)}</p>
        <p class="meta"><strong>Status:</strong> ${escapeHtml(incident.status)}</p>
        ${fixBlock({ steps: incident.actions }, "What to do")}
        <div class="sources">${sources}</div>
      </article>`)
    );
  }
  root.querySelector(".breach details")?.setAttribute("open", "");
}

function setChipCounts(report) {
  const counts = { all: report.thirdParty.length, breached: 0, high: 0, medium: 0, low: 0 };
  for (const app of report.thirdParty) {
    counts[app.priority] = (counts[app.priority] || 0) + 1;
    if (app.incidents?.length) counts.breached += 1;
  }
  document.querySelectorAll("#third-party-filters .chip").forEach((chip) => {
    const key = chip.dataset.priority;
    const label = chip.dataset.label || chip.textContent.replace(/\s*\d+$/, "");
    chip.dataset.label = label;
    chip.innerHTML = `${escapeHtml(label)}<span class="count">${counts[key] || 0}</span>`;
  });
}

function syncThirdPartyCategorySelect(report) {
  const select = document.getElementById("third-party-category");
  if (!select) return;
  const counts = new Map();
  for (const app of report.thirdParty || []) {
    const cat = app.category || "Custom";
    counts.set(cat, (counts.get(cat) || 0) + 1);
  }
  const categories = [...counts.keys()].sort((a, b) => a.localeCompare(b));
  if (state.thirdPartyCategory !== "all" && !counts.has(state.thirdPartyCategory)) {
    state.thirdPartyCategory = "all";
  }
  select.innerHTML = [
    `<option value="all"${state.thirdPartyCategory === "all" ? " selected" : ""}>All types</option>`,
    ...categories.map(
      (cat) =>
        `<option value="${escapeHtml(cat)}"${state.thirdPartyCategory === cat ? " selected" : ""}>${escapeHtml(
          `${cat} (${counts.get(cat)})`
        )}</option>`
    ),
  ].join("");
}

function renderThirdParty(report) {
  syncThirdPartyCategorySelect(report);
  const root = document.getElementById("third-party");
  const query = state.query.trim().toLowerCase();
  const rows = report.thirdParty
    .filter((app) => {
      if (state.priority === "breached") return app.incidents?.length;
      return state.priority === "all" || app.priority === state.priority;
    })
    .filter((app) => state.thirdPartyCategory === "all" || (app.category || "Custom") === state.thirdPartyCategory)
    .filter((app) => !query || `${app.name} ${app.vendor} ${app.category || ""} ${app.note || ""}`.toLowerCase().includes(query))
    .sort((left, right) => (right.incidents?.length ? 1 : 0) - (left.incidents?.length ? 1 : 0));
  if (!rows.length) {
    root.innerHTML = `<p class="empty">No apps match.</p>`;
    return;
  }
  const paged = paginate(rows, "thirdParty", PAGE_SIZE);
  root.innerHTML = `<table>
    <thead><tr><th>App</th><th>Vendor</th><th>Type</th><th>Risk</th><th>Security news</th></tr></thead>
    <tbody>
      ${paged.items
        .map((app) => {
          const incident = app.incidents?.[0];
          const news = incident
            ? `<span class="breach-link">${badge("breach", "high")} ${escapeHtml(incident.title)} · ${escapeHtml(
                formatDay(incident.date)
              )}</span>`
            : `<span class="meta">${escapeHtml(app.note || "No reported incident")}</span>`;
          return `<tr class="${incident ? "breached" : ""}">
            <td data-label="App">${escapeHtml(app.name)}</td>
            <td data-label="Vendor">${escapeHtml(app.vendor)}</td>
            <td data-label="Type"><span class="surface">${escapeHtml(app.category || "Custom")}</span></td>
            <td data-label="Risk">${badge(app.priority, app.priority === "high" ? "high" : app.priority === "medium" ? "medium" : "low")}</td>
            <td data-label="News">${news}</td>
          </tr>`;
        })
        .join("")}
    </tbody>
  </table>${pagerHtml("thirdParty", paged)}`;
}

function renderChangelog(report) {
  const root = document.getElementById("changelog");
  root.innerHTML = "";
  root.className = "feed";
  const query = state.query.trim().toLowerCase();
  const visibleChangelog = changelogOf(report);
  if (report.changelogError || !visibleChangelog.length) {
    root.className = "stack";
    root.append(
      el(`<article class="card"><p>${escapeHtml(
        report.changelogError
          ? `Changelog feed failed: ${report.changelogError}`
          : `No security or action-required posts for ${appModeLabel()} right now.`
      )}</p></article>`)
    );
    return;
  }
  const items = visibleChangelog.filter(
    (item) => !query || `${item.title} ${item.description || ""} ${(item.categories || []).join(" ")}`.toLowerCase().includes(query)
  );
  if (!items.length) {
    root.className = "stack";
    root.append(el(`<article class="card"><p class="meta">No changelog posts match your search.</p></article>`));
    return;
  }
  const paged = paginate(items, "changelog", PAGE_SIZE);
  for (const item of paged.items) {
    const security = /security/i.test(`${item.title} ${(item.categories || []).join(" ")}`);
    root.append(
      el(`<article class="feed-item">
        <p class="meta">${escapeHtml(formatDay(item.date))}</p>
        <div>
          <h3>${security ? badge("security", "high") + " " : ""}<a href="${escapeHtml(item.link)}" target="_blank" rel="noreferrer">${escapeHtml(
            item.title
          )}</a></h3>
          <p class="meta">${audienceTagHtml(item.audience, { includeAll: true })}${
            (item.categories || []).length ? ` ${escapeHtml((item.categories || []).slice(0, 3).join(" · "))}` : ""
          }</p>
          <p class="clamp">${escapeHtml(item.description || "")}</p>
        </div>
      </article>`)
    );
  }
  const pager = pagerHtml("changelog", paged);
  if (pager) root.append(el(`<div style="padding:0 18px 12px">${pager}</div>`));
}

/* Quick-jump search dropdown (especially useful on Dashboard without hijacking view) */
function renderQuickResults(report) {
  const box = document.getElementById("quick-results");
  if (!box) return;
  const q = state.query.trim().toLowerCase();
  if (!q || !report || document.activeElement?.id !== "side-search") {
    box.hidden = true;
    box.innerHTML = "";
    return;
  }
  const sections = [];
  const apps = (report.apps || [])
    .filter((a) => a.name.toLowerCase().includes(q) || a.repos.some((r) => r.repo.toLowerCase().includes(q)))
    .slice(0, 4);
  if (apps.length) {
    sections.push(
      `<div class="quick-group">Your apps</div>${apps
        .map(
          (a) =>
            `<button type="button" class="quick-item" data-quick-app="${escapeHtml(a.name)}"><span>${escapeHtml(
              a.name
            )}</span><span class="meta">${escapeHtml(kindLabel(appKind(a)))}</span></button>`
        )
        .join("")}`
    );
  }
  const tp = (report.thirdParty || [])
    .filter((a) => `${a.name} ${a.vendor}`.toLowerCase().includes(q))
    .slice(0, 3);
  if (tp.length) {
    sections.push(
      `<div class="quick-group">Third-party</div>${tp
        .map(
          (a) =>
            `<button type="button" class="quick-item" data-quick-route="#third-party"><span>${escapeHtml(
              a.name
            )}</span><span class="meta">${escapeHtml(a.vendor)}</span></button>`
        )
        .join("")}`
    );
  }
  const cves = openDependencyCves(report)
    .filter((c) => `${c.package} ${c.id} ${c.cve || ""} ${c.summary}`.toLowerCase().includes(q))
    .slice(0, 3);
  if (cves.length) {
    sections.push(
      `<div class="quick-group">Advisories</div>${cves
        .map(
          (c) =>
            `<button type="button" class="quick-item" data-quick-route="#hits/shopify"><span>${escapeHtml(
              c.package
            )}</span><span class="meta">${escapeHtml(c.cve || c.id)}</span></button>`
        )
        .join("")}`
    );
  }
  if (!sections.length) {
    box.hidden = true;
    box.innerHTML = "";
    return;
  }
  box.innerHTML = sections.join("");
  box.hidden = false;
}

const loadUi = { timer: null, progressTimer: null, started: 0 };

function setLoadBanner({ title, detail, visible }) {
  const banner = document.getElementById("load-banner");
  const titleEl = document.getElementById("load-title");
  const detailEl = document.getElementById("load-detail");
  if (titleEl && title) titleEl.textContent = title;
  if (detailEl && detail) detailEl.textContent = detail;
  if (banner) banner.hidden = !visible;
}

function tickLoadElapsed() {
  const elapsed = document.getElementById("load-elapsed");
  if (!elapsed || !loadUi.started) return;
  elapsed.textContent = `${Math.max(0, Math.round((Date.now() - loadUi.started) / 1000))}s`;
}

async function pollProgress() {
  try {
    const res = await fetch("/api/progress", { cache: "no-store" });
    if (!res.ok) return;
    const progress = await res.json();
    if (progress?.running && progress.stage) {
      const detailEl = document.getElementById("load-detail");
      if (detailEl) detailEl.textContent = progress.stage;
    }
  } catch {
    // ignore transient poll failures
  }
}

function startLoadUi({ fresh = false, hasData = false, scope = "all", background = false } = {}) {
  loadUi.started = Date.now();
  document.body.classList.toggle("is-loading", !hasData);
  document.body.classList.toggle("is-refreshing", hasData);
  document.querySelector("main")?.setAttribute("aria-busy", hasData ? "false" : "true");
  const pageScope = scope && scope !== "all" && scope !== "dashboard";
  const pageName = pageRefreshLabel(scope);
  setLoadBanner({
    visible: true,
    title:
      scope === "local"
        ? "Quick local scan"
        : background
          ? "Updating in background"
          : pageScope
            ? `Refreshing ${pageName}`
            : fresh
              ? "Rescanning all repos & feeds"
              : hasData
                ? "Refreshing dashboard"
                : "Loading dashboard",
    detail:
      scope === "local"
        ? "Re-scanning local repos and lockfiles using cached public feeds."
        : background
          ? "Showing your last saved report while checking for updates."
          : pageScope
            ? `Updating ${pageName} only.`
            : "Checking local repos, npm, OSV, CISA, App Store listings, and public feeds.",
  });
  tickLoadElapsed();
  clearInterval(loadUi.timer);
  clearInterval(loadUi.progressTimer);
  loadUi.timer = setInterval(tickLoadElapsed, 1000);
  loadUi.progressTimer = setInterval(pollProgress, 900);
}

function stopLoadUi() {
  clearInterval(loadUi.timer);
  clearInterval(loadUi.progressTimer);
  loadUi.timer = null;
  loadUi.progressTimer = null;
  loadUi.started = 0;
  document.body.classList.remove("is-loading", "is-refreshing");
  document.querySelector("main")?.setAttribute("aria-busy", "false");
  setLoadBanner({ visible: false });
}

function errorCard(message) {
  return `<article class="card load-error">
    <h3>Could not load this view</h3>
    <p>${escapeHtml(message)}</p>
    <button type="button" data-retry>Try again</button>
  </article>`;
}

function showLoadError(error) {
  const message = error?.message || "The dashboard report did not load.";
  stopLoadUi();
  showToast({ message, tone: "error", timeout: 6000 });
  document.getElementById("generated").textContent = "Scan failed";
  const html = errorCard(message);
  const kpi = document.getElementById("kpi-strip");
  if (kpi) kpi.innerHTML = html;
  for (const id of ["todo-panel", "platforms-panel", "health-trend-panel", "feed-panel", "incident-panel", "apps-panel"]) {
    const panel = document.getElementById(id);
    if (panel) {
      panel.classList.remove("skeleton-card");
      panel.removeAttribute("aria-hidden");
      panel.innerHTML = `<div class="panel-head"><span>Unavailable</span></div><p class="meta">The scan did not finish, so this card is empty.</p>`;
    }
  }
  for (const id of ["feed-list", "apps", "hits", "breached", "act-now", "deadlines", "incidents", "changelog"]) {
    const root = document.getElementById(id);
    if (!root) continue;
    root.className = id === "feed-list" || id === "changelog" ? "stack" : root.className.replace(/\bfeed\b/, "stack");
    root.innerHTML = html;
  }
  const table = document.getElementById("third-party");
  if (table) table.innerHTML = html;
}

function render(report, { preserveOrder = false, preserveScroll = false } = {}) {
  const scrollY = preserveScroll ? window.scrollY : null;
  state.report = report;
  if (!state.appModeUserSet && report?.appMode) {
    state.appMode = normalizeAppMode(report.appMode);
  }
  syncAppModeButtons();
  setChipCounts(report);
  setBreachChipCounts(report);
  setHitsChipCounts(report);
  setAppSeverityChipCounts(report);
  setFeedChipCounts(report);
  renderHeader(report);
  renderDashboard(report);
  renderFeed(report);
  renderActNow(report);
  renderApps(report, { preserveOrder });
  renderHits(report);
  renderBreached(report);
  renderIncidents(report);
  renderThirdParty(report);
  renderChangelog(report);
  if (state.drawerApp) renderAppDrawer(report);
  showView((location.hash || "#dashboard").slice(1));
  document.querySelectorAll(".skeleton-card").forEach((node) => {
    node.classList.remove("skeleton-card");
    node.removeAttribute("aria-hidden");
  });
  if (scrollY != null) window.scrollTo(0, scrollY);
}

function findingCount(report) {
  return allFindings(report).length;
}

function applyAckToReport(report, ids, checked) {
  const wanted = new Set(ids);
  for (const app of report.apps || []) {
    for (const finding of app.findings || []) {
      if (wanted.has(finding.id)) finding.acknowledged = checked;
    }
  }
  report.acks = report.acks || {};
  for (const id of ids) {
    if (checked) report.acks[id] = true;
    else delete report.acks[id];
  }
}

async function saveAck(ids, checked, { silentToast = false } = {}) {
  if (!state.report || !ids.length) return;
  const lockKey = ids.join(",");
  if (ackSaving.has(lockKey)) return;
  ackSaving.add(lockKey);
  applyAckToReport(state.report, ids, checked);
  render(state.report, { preserveOrder: true, preserveScroll: true });
  try {
    const response = await fetch("/api/acks", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids, checked }),
    });
    const payload = await response.json();
    if (!response.ok || payload.error) throw new Error(payload.error || "Could not save review");
    if (!silentToast) {
      showToast({
        message: checked ? "Marked as reviewed" : "Moved back to open",
        tone: "ok",
        actionLabel: "Undo",
        onAction: () => saveAck(ids, !checked, { silentToast: true }),
      });
    }
  } catch (error) {
    applyAckToReport(state.report, ids, !checked);
    render(state.report, { preserveOrder: true, preserveScroll: true });
    showToast({ message: error.message || "Could not save review", tone: "error", timeout: 5500 });
  } finally {
    ackSaving.delete(lockKey);
  }
}

async function refreshSingleApp(appName) {
  if (!appName || refreshingApps.has(appName)) return;
  const previous = state.report;
  const prevApp = previous?.apps?.find((a) => a.name === appName);
  const prevOpen = prevApp ? openFindings(prevApp).length : null;
  refreshingApps.add(appName);
  document.querySelectorAll(`[data-refresh-app="${CSS.escape(appName)}"]`).forEach((btn) => {
    btn.disabled = true;
    btn.classList.add("is-spinning");
  });
  try {
    const params = new URLSearchParams({ fresh: "1", scope: "local", app: appName });
    const response = await fetch(`/api/report?${params.toString()}`, { cache: "no-store" });
    const report = await response.json();
    if (!response.ok || report.error) throw new Error(report.error || `Could not rescan ${appName}`);
    refreshingApps.delete(appName);
    render(report, { preserveOrder: true, preserveScroll: true });
    const nextApp = report.apps?.find((a) => a.name === appName);
    const nextOpen = nextApp ? openFindings(nextApp).length : null;
    let deltaText = "";
    if (prevOpen != null && nextOpen != null) {
      const diff = prevOpen - nextOpen;
      if (diff > 0) deltaText = ` · ${diff} finding${diff === 1 ? "" : "s"} cleared`;
      else if (diff < 0) deltaText = ` · ${-diff} new finding${diff === -1 ? "" : "s"}`;
      else deltaText = " · no change";
    }
    showToast({ message: `Rescanned ${appName}${deltaText}`, tone: "ok" });
  } catch (error) {
    refreshingApps.delete(appName);
    document.querySelectorAll(`[data-refresh-app="${CSS.escape(appName)}"]`).forEach((btn) => {
      btn.disabled = false;
      btn.classList.remove("is-spinning");
    });
    showToast({ message: error.message || `Could not rescan ${appName}`, tone: "error", timeout: 5500 });
  }
}

let activeLoad = null;

const STOP_BTN_HTML = `<svg class="stop-ico" viewBox="0 0 24 24" width="13" height="13" fill="currentColor" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2" /></svg><span>Stop</span>`;

function restoreRefreshButtons() {
  const refreshBtn = document.getElementById("refresh");
  const localBtn = document.getElementById("refresh-local");
  for (const button of [refreshBtn, localBtn].filter(Boolean)) {
    if (button.dataset.origHtml) {
      button.innerHTML = button.dataset.origHtml;
      delete button.dataset.origHtml;
    }
    button.disabled = false;
    button.classList.remove("is-spinning", "is-stop");
  }
}

function stopActiveRefresh() {
  if (!activeLoad) return;
  const current = activeLoad;
  activeLoad = null;
  loadSeq += 1;
  try {
    current.controller.abort();
  } catch {
    // ignore
  }
  fetch("/api/report/cancel", { method: "POST" }).catch(() => {});
  stopLoadUi();
  restoreRefreshButtons();
  showToast({ message: "Refresh stopped", tone: "ok" });
}

async function load({ fresh = false, scope = "all", background = false } = {}) {
  const mySeq = ++loadSeq;
  const controller = new AbortController();
  const refreshBtn = document.getElementById("refresh");
  const localBtn = document.getElementById("refresh-local");
  const buttons = [refreshBtn, localBtn].filter(Boolean);
  const activeBtn = scope === "local" ? localBtn : refreshBtn;
  const previous = state.report;
  const pageScope = scope && scope !== "all" && scope !== "dashboard";

  restoreRefreshButtons();
  for (const button of buttons) {
    if (button === activeBtn) {
      button.dataset.origHtml = button.innerHTML;
      button.innerHTML = STOP_BTN_HTML;
      button.disabled = false;
      button.classList.add("is-stop");
    } else {
      button.disabled = true;
    }
  }
  activeLoad = { seq: mySeq, controller, button: activeBtn };
  startLoadUi({ fresh, hasData: Boolean(previous), scope, background });
  try {
    const params = new URLSearchParams();
    if (fresh) params.set("fresh", "1");
    if (pageScope) params.set("scope", scope);
    const query = params.toString();
    const response = await fetch(query ? `/api/report?${query}` : "/api/report", {
      cache: "no-store",
      signal: controller.signal,
    });
    const report = await response.json();
    if (!response.ok || report.error) throw new Error(report.error || "The dashboard report did not load.");
    if (mySeq !== loadSeq) return;
    render(report, { preserveScroll: Boolean(previous) && (pageScope || background) });
    stopLoadUi();
    if (fresh && previous) {
      if (scope === "local") {
        const cleared = findingCount(previous) - findingCount(report);
        const deltaText =
          cleared > 0
            ? ` · ${cleared} finding${cleared === 1 ? "" : "s"} cleared`
            : cleared < 0
              ? ` · ${-cleared} new finding${cleared === -1 ? "" : "s"}`
              : " · no change";
        showToast({ message: `Local scan done${deltaText}`, tone: "ok" });
      } else if (pageScope) {
        showToast({ message: `${pageRefreshLabel(scope)} refreshed`, tone: "ok" });
      } else {
        const cleared = findingCount(previous) - findingCount(report);
        const msg =
          cleared > 0
            ? `Rescan complete · ${cleared} finding${cleared === 1 ? "" : "s"} cleared`
            : cleared < 0
              ? `Rescan complete · ${-cleared} new finding${cleared === -1 ? "" : "s"}`
              : "Rescan complete · no changes";
        showToast({ message: msg, tone: "ok" });
      }
    }
  } catch (error) {
    if (error?.name === "AbortError" || mySeq !== loadSeq) return;
    if (previous) {
      stopLoadUi();
      showToast({ message: error.message || "Refresh failed", tone: "error", timeout: 6000 });
    } else {
      showLoadError(error);
    }
  } finally {
    if (activeLoad?.seq === mySeq) {
      activeLoad = null;
      restoreRefreshButtons();
    }
  }
}

async function boot() {
  showView((location.hash || "#dashboard").slice(1));
  try {
    const res = await fetch("/api/report?cached=1", { cache: "no-store" });
    const cached = await res.json();
    if (res.ok && cached && !cached.empty && Array.isArray(cached.apps)) {
      render(cached);
      load({ fresh: false, scope: "all", background: true });
      return;
    }
  } catch {
    // fall through to normal load
  }
  load({ fresh: false, scope: "all" });
}

document.getElementById("refresh")?.addEventListener("click", (event) => {
  if (activeLoad?.button === event.currentTarget) {
    stopActiveRefresh();
    return;
  }
  load({ fresh: true, scope: "all" });
});

document.getElementById("refresh-local")?.addEventListener("click", (event) => {
  if (activeLoad?.button === event.currentTarget) {
    stopActiveRefresh();
    return;
  }
  load({ fresh: true, scope: "local" });
});

const THEME_KEY = "shopify-guard-theme";
function syncThemeButton() {
  const isLight = document.documentElement.dataset.theme === "light";
  const label = document.getElementById("theme-label");
  const button = document.getElementById("theme-toggle");
  if (label) label.textContent = isLight ? "Dark" : "Day";
  if (button) button.setAttribute("aria-label", isLight ? "Switch to dark mode" : "Switch to day mode");
}
syncThemeButton();
document.getElementById("theme-toggle")?.addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "light" ? "dark" : "light";
  document.documentElement.dataset.theme = next;
  localStorage.setItem(THEME_KEY, next);
  syncThemeButton();
});

document.getElementById("third-party-category")?.addEventListener("change", (event) => {
  state.thirdPartyCategory = event.target.value || "all";
  state.pages.thirdParty = 1;
  if (state.report) renderThirdParty(state.report);
});

document.querySelectorAll("#third-party-filters .chip").forEach((chip) => {
  chip.addEventListener("click", () => {
    document.querySelectorAll("#third-party-filters .chip").forEach((item) => item.classList.remove("active"));
    chip.classList.add("active");
    state.priority = chip.dataset.priority;
    state.pages.thirdParty = 1;
    syncHash();
    if (state.report) renderThirdParty(state.report);
  });
});

document.querySelectorAll("#hits-filters .chip").forEach((chip) => {
  chip.addEventListener("click", () => {
    document.querySelectorAll("#hits-filters .chip").forEach((item) => item.classList.remove("active"));
    chip.classList.add("active");
    state.hitsFilter = chip.dataset.hitsFilter;
    syncHash();
    if (state.report) {
      setHitsChipCounts(state.report);
      renderHits(state.report);
    }
  });
});

document.querySelectorAll("#hits-severity-filters .chip").forEach((chip) => {
  chip.addEventListener("click", () => {
    document.querySelectorAll("#hits-severity-filters .chip").forEach((item) => item.classList.remove("active"));
    chip.classList.add("active");
    state.hitsSeverity = chip.dataset.hitsSeverity;
    syncHash();
    if (state.report) renderHits(state.report);
  });
});

document.querySelectorAll("#app-severity-filters .chip").forEach((chip) => {
  chip.addEventListener("click", () => {
    document.querySelectorAll("#app-severity-filters .chip").forEach((item) => item.classList.remove("active"));
    chip.classList.add("active");
    state.appSeverity = chip.dataset.appSeverity;
    syncHash();
    if (state.report) renderApps(state.report);
  });
});

document.querySelectorAll("#breach-filters .chip").forEach((chip) => {
  chip.addEventListener("click", () => {
    document.querySelectorAll("#breach-filters .chip").forEach((item) => item.classList.remove("active"));
    chip.classList.add("active");
    state.breachFilter = chip.dataset.breachFilter;
    syncHash();
    if (state.report) renderBreached(state.report);
  });
});

document.querySelectorAll("#feed-filters .chip").forEach((chip) => {
  chip.addEventListener("click", () => {
    document.querySelectorAll("#feed-filters .chip").forEach((item) => item.classList.remove("active"));
    chip.classList.add("active");
    state.feedFilter = chip.dataset.feedFilter;
    state.pages.feed = 1;
    syncHash();
    if (state.report) renderFeed(state.report);
  });
});

document.querySelectorAll("[data-toggle-reviewed]").forEach((btn) => {
  btn.addEventListener("click", () => {
    state.showReviewed = !state.showReviewed;
    syncReviewedButtons();
    if (!state.report) return;
    setAppSeverityChipCounts(state.report);
    setHitsChipCounts(state.report);
    renderApps(state.report, { preserveOrder: true });
    renderHits(state.report);
    renderBreached(state.report);
    renderIncidents(state.report);
    renderActNow(state.report);
    if (state.drawerApp) renderAppDrawer(state.report);
  });
});

function rerenderCurrentSearch() {
  state.pages.feed = 1;
  state.pages.thirdParty = 1;
  state.pages.changelog = 1;
  syncFilterBar();
  if (!state.report) return;
  renderQuickResults(state.report);
  if (state.view === "third-party") renderThirdParty(state.report);
  else if (state.view === "feed") renderFeed(state.report);
  else if (state.view === "hits") renderHits(state.report);
  else if (state.view === "apps") renderApps(state.report);
  else if (state.view === "breached") renderBreached(state.report);
  else if (state.view === "act-now") renderActNow(state.report);
  else if (state.view === "changelog") renderChangelog(state.report);
}

const sideSearch = document.getElementById("side-search");
sideSearch?.addEventListener("input", (event) => {
  state.query = event.target.value;
  rerenderCurrentSearch();
});
sideSearch?.addEventListener("focus", () => {
  if (state.report) renderQuickResults(state.report);
});

document.getElementById("clear-search")?.addEventListener("click", () => {
  state.query = "";
  if (sideSearch) sideSearch.value = "";
  rerenderCurrentSearch();
});

document.getElementById("menu")?.addEventListener("click", () => {
  const isOpen = document.getElementById("sidebar")?.classList.contains("open");
  setSidebarOpen(!isOpen);
});

document.getElementById("sidebar-backdrop")?.addEventListener("click", () => {
  setSidebarOpen(false);
});

document.getElementById("drawer-close")?.addEventListener("click", closeAppDrawer);
document.getElementById("drawer-backdrop")?.addEventListener("click", closeAppDrawer);

window.addEventListener("hashchange", () => {
  showView((location.hash || "#dashboard").slice(1));
});

function fallbackCopy(text) {
  const area = document.createElement("textarea");
  area.value = text;
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.append(area);
  area.select();
  try {
    document.execCommand("copy");
    return true;
  } catch {
    return false;
  } finally {
    area.remove();
  }
}

document.addEventListener("click", (event) => {
  const quickBox = document.getElementById("quick-results");
  if (quickBox && !event.target.closest(".search-wrap")) {
    quickBox.hidden = true;
  }

  const openPlatformsBtn = event.target.closest("[data-open-platforms]");
  if (openPlatformsBtn) {
    openPlatformModal();
    return;
  }

  const pageBtn = event.target.closest("[data-page-key]");
  if (pageBtn && state.report) {
    const key = pageBtn.dataset.pageKey;
    const nextPage = Number(pageBtn.dataset.page) || 1;
    state.pages[key] = nextPage;
    if (key === "incidents") renderIncidentPanel(state.report);
    else if (key === "feed") renderFeed(state.report);
    else if (key === "thirdParty") renderThirdParty(state.report);
    else if (key === "changelog") renderChangelog(state.report);
    return;
  }

  const feedTopic = event.target.closest("[data-open-feed-topic]");
  if (feedTopic && state.report) {
    event.preventDefault();
    const topic = feedTopic.dataset.openFeedTopic || "";
    state.feedFilter = "breach";
    state.pages.feed = 1;
    state.query = topic;
    if (sideSearch) sideSearch.value = topic;
    showView("feed?cat=breach");
    renderFeed(state.report);
    syncFilterBar();
    window.scrollTo({ top: 0, behavior: "smooth" });
    return;
  }

  const quickApp = event.target.closest("[data-quick-app]");
  if (quickApp) {
    if (quickBox) quickBox.hidden = true;
    openAppDrawer(quickApp.dataset.quickApp);
    return;
  }

  const quickRoute = event.target.closest("[data-quick-route]");
  if (quickRoute) {
    if (quickBox) quickBox.hidden = true;
    showView(quickRoute.dataset.quickRoute.slice(1));
    rerenderCurrentSearch();
    return;
  }

  const ackBtn = event.target.closest("[data-ack-btn]");
  if (ackBtn && state.report) {
    event.stopPropagation();
    const ids = (ackBtn.dataset.ackIds || ackBtn.dataset.ackBtn || "")
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean);
    const nextChecked = ackBtn.dataset.ackChecked !== "1";
    saveAck(ids, nextChecked);
    return;
  }

  const pkgToggle = event.target.closest("[data-pkg-toggle]");
  if (pkgToggle && state.report) {
    const name = pkgToggle.dataset.pkgToggle;
    if (state.pkgShowAll.has(name)) state.pkgShowAll.delete(name);
    else state.pkgShowAll.add(name);
    renderAppDrawer(state.report);
    return;
  }

  const metricBtn = event.target.closest("[data-trend-metric]");
  if (metricBtn && state.report) {
    state.trendMetric = metricBtn.dataset.trendMetric;
    renderTrendPanel(state.report);
    return;
  }

  const refreshAppBtn = event.target.closest("[data-refresh-app]");
  if (refreshAppBtn && state.report) {
    event.stopPropagation();
    event.preventDefault();
    refreshSingleApp(refreshAppBtn.dataset.refreshApp);
    return;
  }

  const openAppEl = event.target.closest("[data-open-app]");
  if (openAppEl && state.report && !event.target.closest("a[target='_blank'], button.copy, summary")) {
    event.preventDefault();
    openAppDrawer(openAppEl.dataset.openApp);
    return;
  }

  const retry = event.target.closest("[data-retry]");
  if (retry) {
    load({ fresh: true, scope: state.report ? currentRefreshScope() : "all" });
    return;
  }

  const copyBtn = event.target.closest(".copy");
  if (!copyBtn) return;
  const text = copyBtn.dataset.copy || "";
  const onCopied = () => {
    copyBtn.textContent = "Copied";
    copyBtn.classList.add("copied");
    setTimeout(() => {
      copyBtn.textContent = "Copy";
      copyBtn.classList.remove("copied");
    }, 1500);
  };
  if (navigator.clipboard?.writeText) {
    navigator.clipboard
      .writeText(text)
      .then(onCopied)
      .catch(() => {
        if (fallbackCopy(text)) onCopied();
        else showToast({ message: "Could not copy command to clipboard", tone: "error" });
      });
  } else if (fallbackCopy(text)) {
    onCopied();
  } else {
    showToast({ message: "Could not copy command to clipboard", tone: "error" });
  }
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Enter" || event.key === " ") {
    const card = document.activeElement?.closest?.(".app-card[data-open-app]");
    if (card && document.activeElement === card) {
      event.preventDefault();
      openAppDrawer(card.dataset.openApp);
      return;
    }
  }
  const tag = document.activeElement?.tagName;
  if (event.key === "/" && tag !== "INPUT" && tag !== "TEXTAREA") {
    event.preventDefault();
    sideSearch?.focus();
    return;
  }
  if (event.key === "Escape") {
    const quickBox = document.getElementById("quick-results");
    if (quickBox && !quickBox.hidden) {
      quickBox.hidden = true;
      return;
    }
    if (state.drawerApp) {
      closeAppDrawer();
      return;
    }
    if (thirdPartyPicker.open) {
      closeThirdPartyModal();
      return;
    }
    if (platformPicker.open) {
      closePlatformModal();
      return;
    }
    if (repoPicker.open) {
      closeRepoModal();
      return;
    }
    if (document.getElementById("sidebar")?.classList.contains("open")) {
      setSidebarOpen(false);
      return;
    }
    if (document.activeElement?.id === "side-search") {
      state.query = "";
      sideSearch.value = "";
      rerenderCurrentSearch();
      sideSearch.blur();
    }
  }
});

document.getElementById("health-trend-panel")?.addEventListener("pointermove", (event) => {
  const chart = event.target.closest(".trend-chart");
  const svg = chart?.querySelector(".trend-svg");
  if (!chart || !svg || !trendView.points.length) return;
  setTrendActive(chart, nearestTrendIndex(svg, event.clientX));
});

document.getElementById("health-trend-panel")?.addEventListener("pointerleave", (event) => {
  const chart = event.currentTarget.querySelector(".trend-chart");
  if (!chart || chart.contains(event.relatedTarget)) return;
  clearTrendActive(chart);
});

document.getElementById("health-trend-panel")?.addEventListener("click", (event) => {
  if (event.target.closest("[data-trend-metric]")) return;
  const chart = event.target.closest(".trend-chart");
  const svg = chart?.querySelector(".trend-svg");
  if (!chart || !svg || !trendView.points.length) return;
  const index = nearestTrendIndex(svg, event.clientX);
  if (trendView.pinned === index) clearTrendActive(chart, { force: true });
  else setTrendActive(chart, index, { pin: true });
});

document.getElementById("health-trend-panel")?.addEventListener("keydown", (event) => {
  const chart = event.target.closest(".trend-chart");
  if (!chart || !trendView.points.length) return;
  if (!["ArrowLeft", "ArrowRight", "Home", "End", "Escape"].includes(event.key)) return;
  event.preventDefault();
  if (event.key === "Escape") {
    clearTrendActive(chart, { force: true });
    return;
  }
  const current = trendView.active ?? trendView.points.length - 1;
  const next =
    event.key === "Home"
      ? 0
      : event.key === "End"
        ? trendView.points.length - 1
        : event.key === "ArrowLeft"
          ? Math.max(0, current - 1)
          : Math.min(trendView.points.length - 1, current + 1);
  setTrendActive(chart, next, { pin: true });
});

/* Repository / Folder Picker Modal */
const repoPicker = {
  open: false,
  root: "",
  repos: [],
  selected: new Set(),
  kinds: new Map(),
  detectedKinds: new Map(),
  initialKinds: new Map(),
  distributions: new Map(),
  detectedDistributions: new Map(),
  initialDistributions: new Map(),
  filter: "all",
  query: "",
  loading: false,
};

function updateRepoModalCount() {
  const countEl = document.getElementById("repo-modal-count");
  if (!countEl) return;
  const n = repoPicker.selected.size;
  countEl.textContent = `${n} repo${n === 1 ? "" : "s"} selected`;
}

function visiblePickerRepos() {
  const q = repoPicker.query.trim().toLowerCase();
  return repoPicker.repos.filter((repo) => {
    if (repoPicker.filter === "shopify" && !repo.hasShopifyToml) return false;
    if (repoPicker.filter === "selected" && !repoPicker.selected.has(repo.name)) return false;
    if (q && !`${repo.name} ${repo.appName || ""}`.toLowerCase().includes(q)) return false;
    return true;
  });
}

function renderRepoModalList() {
  const list = document.getElementById("repo-modal-list");
  if (!list) return;
  updateRepoModalCount();
  if (repoPicker.loading) {
    list.innerHTML = `<p class="empty">Reading folders…</p>`;
    return;
  }
  const items = visiblePickerRepos();
  if (!items.length) {
    list.innerHTML = `<p class="empty">${
      repoPicker.repos.length ? "No folders match that filter." : "No subfolders found in this folder."
    }</p>`;
    return;
  }
  list.innerHTML = items
    .map((repo) => {
      const checked = repoPicker.selected.has(repo.name);
      const kind = repoPicker.kinds.get(repo.name) || repo.kind || repo.detectedKind || "remix";
      const dist = repoPicker.distributions.get(repo.name) || repo.distribution || repo.detectedDistribution || "custom";
      const showKindToggle = checked || repo.hasShopifyToml || repo.hasPackageJson;
      const tags = [];
      if (repo.hasShopifyToml) tags.push(`<span class="surface">shopify.app.toml</span>`);
      else if (repo.hasPackageJson) tags.push(`<span class="surface">package.json</span>`);
      if (repo.hasExtensions) tags.push(`<span class="surface">extensions</span>`);
      if (showKindToggle) {
        tags.push(
          `<button type="button" class="repo-dist-toggle ${dist === "public" ? "is-public" : "is-custom"}" data-repo-dist-toggle="${escapeHtml(
            repo.name
          )}" title="Auto-detected from repo. Click to switch between Public and Custom">${escapeHtml(
            appDistributionLabel(dist)
          )}</button>`
        );
        tags.push(
          `<button type="button" class="repo-kind-toggle ${kind === "extension" ? "is-ext" : ""}" data-repo-kind-toggle="${escapeHtml(
            repo.name
          )}" title="Click to switch between Remix / Node and Extension">${escapeHtml(kindLabel(kind))}</button>`
        );
      }
      return `<div class="repo-row ${checked ? "is-selected" : ""}">
        <label class="repo-row-left">
          <input type="checkbox" data-repo-pick="${escapeHtml(repo.name)}" ${checked ? "checked" : ""} />
          <span class="repo-row-names">
            <code>${escapeHtml(repo.name)}</code>
            ${repo.appName && repo.appName !== repo.name ? `<span class="meta">${escapeHtml(repo.appName)}</span>` : ""}
          </span>
        </label>
        <span class="repo-row-tags">${tags.join("")}</span>
      </div>`;
    })
    .join("");
}

async function fetchRepoListing(targetRoot = null) {
  repoPicker.loading = true;
  renderRepoModalList();
  try {
    const qs = targetRoot ? `?root=${encodeURIComponent(targetRoot)}` : "";
    const res = await fetch(`/api/repos${qs}`, { cache: "no-store" });
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error || "Could not read folder");
    repoPicker.root = data.root || "";
    repoPicker.repos = data.repos || [];
    repoPicker.selected = new Set(repoPicker.repos.filter((r) => r.selected).map((r) => r.name));
    repoPicker.kinds = new Map();
    repoPicker.detectedKinds = new Map();
    repoPicker.initialKinds = new Map();
    repoPicker.distributions = new Map();
    repoPicker.detectedDistributions = new Map();
    repoPicker.initialDistributions = new Map();
    for (const repo of repoPicker.repos) {
      const detected = repo.detectedKind || "remix";
      const current = repo.kind || detected;
      repoPicker.detectedKinds.set(repo.name, detected);
      repoPicker.kinds.set(repo.name, current);
      repoPicker.initialKinds.set(repo.name, current);
      const detectedDist = repo.detectedDistribution || "custom";
      const currentDist = repo.distribution || detectedDist;
      repoPicker.detectedDistributions.set(repo.name, detectedDist);
      repoPicker.distributions.set(repo.name, currentDist);
      repoPicker.initialDistributions.set(repo.name, currentDist);
    }
    const rootInput = document.getElementById("repo-root-input");
    if (rootInput) rootInput.value = repoPicker.root;
    if (!data.exists) {
      showToast({ message: `Folder not found: ${data.root}`, tone: "error" });
    }
  } catch (error) {
    repoPicker.repos = [];
    showToast({ message: error.message || "Could not read folder", tone: "error" });
  } finally {
    repoPicker.loading = false;
    renderRepoModalList();
  }
}

function openRepoModal() {
  repoPicker.open = true;
  repoPicker.query = "";
  repoPicker.filter = "all";
  const searchEl = document.getElementById("repo-modal-search");
  if (searchEl) searchEl.value = "";
  document.querySelectorAll("#repo-modal-filters .chip").forEach((c) => {
    c.classList.toggle("active", c.dataset.repoFilter === "all");
  });
  const modal = document.getElementById("repo-modal");
  const backdrop = document.getElementById("repo-modal-backdrop");
  if (modal) {
    modal.hidden = false;
    modal.setAttribute("aria-hidden", "false");
  }
  if (backdrop) backdrop.hidden = false;
  fetchRepoListing();
}

function closeRepoModal() {
  repoPicker.open = false;
  const modal = document.getElementById("repo-modal");
  const backdrop = document.getElementById("repo-modal-backdrop");
  if (modal) {
    modal.hidden = true;
    modal.setAttribute("aria-hidden", "true");
  }
  if (backdrop) backdrop.hidden = true;
}

document.getElementById("open-repos")?.addEventListener("click", openRepoModal);
document.getElementById("repo-modal-close")?.addEventListener("click", closeRepoModal);
document.getElementById("repo-cancel-btn")?.addEventListener("click", closeRepoModal);
document.getElementById("repo-modal-backdrop")?.addEventListener("click", closeRepoModal);

document.getElementById("repo-load-btn")?.addEventListener("click", () => {
  const val = document.getElementById("repo-root-input")?.value?.trim();
  if (val) fetchRepoListing(val);
});

document.getElementById("repo-root-input")?.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    const val = event.target.value.trim();
    if (val) fetchRepoListing(val);
  }
});

document.getElementById("repo-browse-btn")?.addEventListener("click", async () => {
  const btn = document.getElementById("repo-browse-btn");
  if (btn) btn.disabled = true;
  try {
    const initialPath = document.getElementById("repo-root-input")?.value?.trim() || repoPicker.root;
    const res = await fetch("/api/repos/browse", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ initialPath }),
    });
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error || "Could not open folder picker");
    if (data.unsupported) {
      showToast({ message: data.message || "Native folder picker is unavailable here. Type or paste a folder path.", tone: "warn" });
      document.getElementById("repo-root-input")?.focus();
      return;
    }
    if (data.path && !data.cancelled) {
      await fetchRepoListing(data.path);
    }
  } catch (error) {
    showToast({ message: error.message || "Could not open folder picker", tone: "error" });
  } finally {
    if (btn) btn.disabled = false;
  }
});

document.getElementById("repo-modal-search")?.addEventListener("input", (event) => {
  repoPicker.query = event.target.value;
  renderRepoModalList();
});

document.querySelectorAll("#repo-modal-filters .chip").forEach((chip) => {
  chip.addEventListener("click", () => {
    document.querySelectorAll("#repo-modal-filters .chip").forEach((c) => c.classList.remove("active"));
    chip.classList.add("active");
    repoPicker.filter = chip.dataset.repoFilter;
    renderRepoModalList();
  });
});

document.getElementById("repo-select-shopify")?.addEventListener("click", () => {
  repoPicker.selected = new Set(repoPicker.repos.filter((r) => r.hasShopifyToml).map((r) => r.name));
  renderRepoModalList();
});

document.getElementById("repo-select-all")?.addEventListener("click", () => {
  for (const repo of visiblePickerRepos()) repoPicker.selected.add(repo.name);
  renderRepoModalList();
});

document.getElementById("repo-clear-all")?.addEventListener("click", () => {
  repoPicker.selected.clear();
  renderRepoModalList();
});

document.getElementById("repo-modal-list")?.addEventListener("click", (event) => {
  const distToggle = event.target.closest("button[data-repo-dist-toggle]");
  if (distToggle) {
    event.preventDefault();
    event.stopPropagation();
    const name = distToggle.dataset.repoDistToggle;
    const current = repoPicker.distributions.get(name) || "custom";
    const next = current === "public" ? "custom" : "public";
    repoPicker.distributions.set(name, next);
    distToggle.classList.toggle("is-public", next === "public");
    distToggle.classList.toggle("is-custom", next !== "public");
    distToggle.textContent = appDistributionLabel(next);
    return;
  }
  const toggle = event.target.closest("button[data-repo-kind-toggle]");
  if (!toggle) return;
  event.preventDefault();
  event.stopPropagation();
  const name = toggle.dataset.repoKindToggle;
  const current = repoPicker.kinds.get(name) || "remix";
  const next = current === "extension" ? "remix" : "extension";
  repoPicker.kinds.set(name, next);
  toggle.classList.toggle("is-ext", next === "extension");
  toggle.textContent = kindLabel(next);
});

document.getElementById("repo-modal-list")?.addEventListener("change", (event) => {
  const input = event.target.closest("input[data-repo-pick]");
  if (!input) return;
  const name = input.dataset.repoPick;
  if (input.checked) repoPicker.selected.add(name);
  else repoPicker.selected.delete(name);
  input.closest(".repo-row")?.classList.toggle("is-selected", input.checked);
  updateRepoModalCount();
});

document.getElementById("repo-save-btn")?.addEventListener("click", async () => {
  const btn = document.getElementById("repo-save-btn");
  const githubRoot = document.getElementById("repo-root-input")?.value?.trim() || repoPicker.root;
  const selectedRepos = [...repoPicker.selected];
  const repoKinds = {};
  const repoDistributions = {};
  let kindChanged = false;
  let distChanged = false;
  for (const repo of repoPicker.repos) {
    const chosen = repoPicker.kinds.get(repo.name);
    const detected = repoPicker.detectedKinds.get(repo.name) || "remix";
    const initial = repoPicker.initialKinds.get(repo.name) || detected;
    if (chosen && (chosen !== detected || repo.kindOverride)) {
      repoKinds[repo.name] = chosen;
    }
    if (repoPicker.selected.has(repo.name) && chosen !== initial) {
      kindChanged = true;
    }
    const chosenDist = repoPicker.distributions.get(repo.name);
    const detectedDist = repoPicker.detectedDistributions.get(repo.name) || "custom";
    const initialDist = repoPicker.initialDistributions.get(repo.name) || detectedDist;
    if (chosenDist && (chosenDist !== detectedDist || repo.distributionOverride)) {
      repoDistributions[repo.name] = chosenDist;
    }
    if (repoPicker.selected.has(repo.name) && chosenDist !== initialDist) {
      distChanged = true;
    }
  }
  if (!githubRoot) {
    showToast({ message: "Please enter a folder path", tone: "error" });
    return;
  }
  if (btn) btn.disabled = true;
  try {
    const res = await fetch("/api/repos", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ githubRoot, selectedRepos, repoKinds, repoDistributions }),
    });
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error || "Could not save repositories");
    closeRepoModal();
    loadSeq += 1;
    const selectedSet = new Set(selectedRepos.map((n) => n.toLowerCase()));
    let needsScan = true;
    if (state.report && Array.isArray(state.report.apps)) {
      const existingRepos = new Set(
        state.report.apps.flatMap((a) => (a.repos || []).map((r) => String(r.repo || "").toLowerCase()))
      );
      const hasNewRepo = selectedRepos.some((name) => !existingRepos.has(name.toLowerCase()));
      state.report.apps = state.report.apps.filter((a) =>
        (a.repos || []).some((r) => selectedSet.has(String(r.repo || "").toLowerCase()))
      );
      const keptNames = new Set(state.report.apps.map((a) => a.name));
      if (Array.isArray(state.report.hits)) {
        state.report.hits = state.report.hits.filter((h) => keptNames.has(h.app));
      }
      if (Array.isArray(state.report.dependencyCves)) {
        state.report.dependencyCves = state.report.dependencyCves
          .map((c) => ({ ...c, repos: (c.repos || []).filter((r) => keptNames.has(r.app)) }))
          .filter((c) => c.repos.length);
      }
      if (state.drawerApp && !keptNames.has(state.drawerApp)) closeAppDrawer();
      render(state.report, { preserveScroll: true });
      needsScan = hasNewRepo || kindChanged || distChanged;
    }
    if (needsScan) {
      showToast({
        message: `Saved ${selectedRepos.length} repo${selectedRepos.length === 1 ? "" : "s"} · scanning new repos…`,
        tone: "ok",
      });
      load({ fresh: true, scope: "local" });
    } else {
      showToast({
        message: `Updated to ${selectedRepos.length} repo${selectedRepos.length === 1 ? "" : "s"}`,
        tone: "ok",
      });
    }
  } catch (error) {
    showToast({ message: error.message || "Could not save repositories", tone: "error" });
  } finally {
    if (btn) btn.disabled = false;
  }
});

/* Platform & Region Picker Modal */
const platformPicker = {
  open: false,
  items: [],
  selected: new Map(),
  shopifyItems: [],
  selectedShopify: new Set(),
  filter: "all",
  query: "",
  loading: false,
};

function updatePlatformModalCount() {
  const countEl = document.getElementById("platform-modal-count");
  if (!countEl) return;
  const s = platformPicker.selectedShopify.size;
  const n = platformPicker.selected.size;
  countEl.textContent = `${s} Shopify · ${n} platform${n === 1 ? "" : "s"} selected`;
}

function renderShopifyComponentsList() {
  const box = document.getElementById("shopify-components-list");
  if (!box) return;
  if (platformPicker.loading) {
    box.innerHTML = `<span class="meta">Loading Shopify services…</span>`;
    return;
  }
  if (!platformPicker.shopifyItems.length) {
    box.innerHTML = `<span class="meta">Could not load Shopify components</span>`;
    return;
  }
  box.innerHTML = platformPicker.shopifyItems
    .map((comp) => {
      const checked = platformPicker.selectedShopify.has(comp.name);
      return `<label class="shopify-svc-chip ${checked ? "is-selected" : ""}">
        <input type="checkbox" data-shopify-comp="${escapeHtml(comp.name)}" ${checked ? "checked" : ""} />
        <span>${escapeHtml(comp.name)}</span>
      </label>`;
    })
    .join("");
}

function visiblePickerPlatforms() {
  const q = platformPicker.query.trim().toLowerCase();
  return platformPicker.items.filter((item) => {
    if (platformPicker.filter === "selected" && !platformPicker.selected.has(item.id)) return false;
    if (q && !`${item.name} ${item.category} ${item.description}`.toLowerCase().includes(q)) return false;
    return true;
  });
}

function renderPlatformModalList() {
  const list = document.getElementById("platform-modal-list");
  if (!list) return;
  updatePlatformModalCount();
  if (platformPicker.loading) {
    list.innerHTML = `<p class="empty">Loading live platform regions…</p>`;
    return;
  }
  const items = visiblePickerPlatforms();
  if (!items.length) {
    list.innerHTML = `<p class="empty">No platforms match that filter.</p>`;
    return;
  }
  list.innerHTML = items
    .map((item) => {
      const checked = platformPicker.selected.has(item.id);
      const chosenRegion = platformPicker.selected.get(item.id) ?? item.region ?? "";
      const regions = Array.isArray(item.regions) ? item.regions : [];
      const hasCurrentInList = !chosenRegion || regions.includes(chosenRegion);
      const regionOptions = [
        `<option value="">Global (all regions)</option>`,
        ...(!hasCurrentInList ? [`<option value="${escapeHtml(chosenRegion)}" selected>${escapeHtml(chosenRegion)}</option>`] : []),
        ...regions.map(
          (reg) => `<option value="${escapeHtml(reg)}" ${chosenRegion === reg ? "selected" : ""}>${escapeHtml(reg)}</option>`
        ),
      ].join("");

      const rightHtml = item.supportsRegions
        ? `<select class="platform-region-select" data-platform-region="${escapeHtml(item.id)}" aria-label="${escapeHtml(
            `${item.name} region`
          )}">${regionOptions}</select>`
        : `<span class="surface">Global only</span>`;

      return `<div class="platform-row ${checked ? "is-selected" : ""}">
        <label class="platform-row-left">
          <input type="checkbox" data-platform-pick="${escapeHtml(item.id)}" ${checked ? "checked" : ""} />
          <span class="platform-row-info">
            <span class="platform-row-title">
              <strong>${escapeHtml(item.name)}</strong>
              <span class="surface">${escapeHtml(item.category)}</span>
            </span>
            <span class="meta">${escapeHtml(item.description)}</span>
          </span>
        </label>
        <div class="platform-row-right">${rightHtml}</div>
      </div>`;
    })
    .join("");
}

async function fetchPlatformCatalog() {
  platformPicker.loading = true;
  renderShopifyComponentsList();
  renderPlatformModalList();
  try {
    const res = await fetch("/api/platforms", { cache: "no-store" });
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error || "Could not load platforms");
    platformPicker.shopifyItems = data.shopifyComponents || [];
    platformPicker.selectedShopify = new Set(
      platformPicker.shopifyItems.filter((item) => item.selected).map((item) => item.name)
    );
    platformPicker.items = data.platforms || [];
    platformPicker.selected = new Map(
      platformPicker.items.filter((item) => item.selected).map((item) => [item.id, item.region || ""])
    );
  } catch (error) {
    platformPicker.shopifyItems = [];
    platformPicker.items = [];
    showToast({ message: error.message || "Could not load platforms", tone: "error" });
  } finally {
    platformPicker.loading = false;
    renderShopifyComponentsList();
    renderPlatformModalList();
  }
}

function openPlatformModal() {
  platformPicker.open = true;
  platformPicker.query = "";
  platformPicker.filter = "all";
  const searchEl = document.getElementById("platform-modal-search");
  if (searchEl) searchEl.value = "";
  document.querySelectorAll("#platform-modal-filters .chip").forEach((c) => {
    c.classList.toggle("active", c.dataset.platformFilter === "all");
  });
  const modal = document.getElementById("platform-modal");
  const backdrop = document.getElementById("platform-modal-backdrop");
  if (modal) {
    modal.hidden = false;
    modal.setAttribute("aria-hidden", "false");
  }
  if (backdrop) backdrop.hidden = false;
  fetchPlatformCatalog();
}

function closePlatformModal() {
  platformPicker.open = false;
  const modal = document.getElementById("platform-modal");
  const backdrop = document.getElementById("platform-modal-backdrop");
  if (modal) {
    modal.hidden = true;
    modal.setAttribute("aria-hidden", "true");
  }
  if (backdrop) backdrop.hidden = true;
}

document.getElementById("platform-modal-close")?.addEventListener("click", closePlatformModal);
document.getElementById("platform-cancel-btn")?.addEventListener("click", closePlatformModal);
document.getElementById("platform-modal-backdrop")?.addEventListener("click", closePlatformModal);

document.getElementById("platform-modal-search")?.addEventListener("input", (event) => {
  platformPicker.query = event.target.value;
  renderPlatformModalList();
});

document.querySelectorAll("#platform-modal-filters .chip").forEach((chip) => {
  chip.addEventListener("click", () => {
    document.querySelectorAll("#platform-modal-filters .chip").forEach((c) => c.classList.remove("active"));
    chip.classList.add("active");
    platformPicker.filter = chip.dataset.platformFilter;
    renderPlatformModalList();
  });
});

document.getElementById("platform-modal-list")?.addEventListener("change", (event) => {
  const checkbox = event.target.closest("input[data-platform-pick]");
  if (checkbox) {
    const id = checkbox.dataset.platformPick;
    const row = checkbox.closest(".platform-row");
    const select = row?.querySelector("select[data-platform-region]");
    if (checkbox.checked) platformPicker.selected.set(id, select?.value || "");
    else platformPicker.selected.delete(id);
    row?.classList.toggle("is-selected", checkbox.checked);
    updatePlatformModalCount();
    return;
  }
  const select = event.target.closest("select[data-platform-region]");
  if (select) {
    const id = select.dataset.platformRegion;
    const row = select.closest(".platform-row");
    const box = row?.querySelector("input[data-platform-pick]");
    platformPicker.selected.set(id, select.value || "");
    if (box && !box.checked) {
      box.checked = true;
      row?.classList.add("is-selected");
    }
    const item = platformPicker.items.find((entry) => entry.id === id);
    if (item) item.region = select.value || "";
    updatePlatformModalCount();
  }
});

document.getElementById("shopify-components-list")?.addEventListener("change", (event) => {
  const box = event.target.closest("input[data-shopify-comp]");
  if (!box) return;
  const name = box.dataset.shopifyComp;
  if (box.checked) platformPicker.selectedShopify.add(name);
  else platformPicker.selectedShopify.delete(name);
  box.closest(".shopify-svc-chip")?.classList.toggle("is-selected", box.checked);
  updatePlatformModalCount();
});

document.getElementById("platform-save-btn")?.addEventListener("click", async () => {
  const btn = document.getElementById("platform-save-btn");
  const platforms = platformPicker.items
    .filter((item) => platformPicker.selected.has(item.id))
    .map((item) => ({ id: item.id, region: platformPicker.selected.get(item.id) || "" }));
  const shopifyComponents = platformPicker.shopifyItems
    .filter((item) => platformPicker.selectedShopify.has(item.name))
    .map((item) => item.name);
  if (btn) btn.disabled = true;
  try {
    const res = await fetch("/api/platforms", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ platforms, shopifyComponents }),
    });
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error || "Could not save platforms");
    closePlatformModal();
    if (state.report && Array.isArray(data.platforms)) {
      loadSeq += 1;
      state.report.platforms = data.platforms;
      if (data.shopify) state.report.shopify = data.shopify;
      render(state.report, { preserveScroll: true });
      showToast({
        message: `Updated to ${data.platforms.length} platform${data.platforms.length === 1 ? "" : "s"}`,
        tone: "ok",
      });
    } else {
      showToast({
        message: `Saved ${platforms.length} platform${platforms.length === 1 ? "" : "s"} · checking live status…`,
        tone: "ok",
      });
      load({ fresh: true, scope: "platforms" });
    }
  } catch (error) {
    showToast({ message: error.message || "Could not save platforms", tone: "error" });
  } finally {
    if (btn) btn.disabled = false;
  }
});

/* Third-Party Apps Manager Modal */
const thirdPartyPicker = {
  open: false,
  items: [],
  selected: new Set(),
  filter: "all",
  category: "all",
  query: "",
  loading: false,
};

function syncThirdPartyModalCategories() {
  const select = document.getElementById("tp-modal-category");
  if (!select) return;
  const counts = new Map();
  for (const item of thirdPartyPicker.items) {
    const cat = item.category || "Custom";
    counts.set(cat, (counts.get(cat) || 0) + 1);
  }
  const categories = [...counts.keys()].sort((a, b) => a.localeCompare(b));
  if (thirdPartyPicker.category !== "all" && !counts.has(thirdPartyPicker.category)) {
    thirdPartyPicker.category = "all";
  }
  select.innerHTML = [
    `<option value="all"${thirdPartyPicker.category === "all" ? " selected" : ""}>All types</option>`,
    ...categories.map(
      (cat) =>
        `<option value="${escapeHtml(cat)}"${thirdPartyPicker.category === cat ? " selected" : ""}>${escapeHtml(
          `${cat} (${counts.get(cat)})`
        )}</option>`
    ),
  ].join("");
}

function updateThirdPartyModalCount() {
  const countEl = document.getElementById("tp-modal-count");
  if (!countEl) return;
  const n = thirdPartyPicker.selected.size;
  countEl.textContent = `${n} app${n === 1 ? "" : "s"} selected`;
}

function visibleThirdPartyPickerItems() {
  const q = thirdPartyPicker.query.trim().toLowerCase();
  return thirdPartyPicker.items
    .map((item, idx) => ({ item, idx }))
    .filter(({ item }) => {
      const isSelected = thirdPartyPicker.selected.has(item.name.toLowerCase());
      if (thirdPartyPicker.filter === "selected" && !isSelected) return false;
      if (thirdPartyPicker.filter === "unselected" && isSelected) return false;
      if (thirdPartyPicker.category !== "all" && (item.category || "Custom") !== thirdPartyPicker.category) return false;
      if (q && !`${item.name} ${item.vendor} ${item.category || ""}`.toLowerCase().includes(q)) return false;
      return true;
    });
}

function renderThirdPartyModalList() {
  const list = document.getElementById("tp-modal-list");
  if (!list) return;
  updateThirdPartyModalCount();
  if (thirdPartyPicker.loading) {
    list.innerHTML = `<p class="empty">Loading third-party app catalog…</p>`;
    return;
  }
  const rows = visibleThirdPartyPickerItems();
  if (!rows.length) {
    list.innerHTML = `<p class="empty">${
      thirdPartyPicker.items.length ? "No apps match that filter." : "No third-party apps available."
    }</p>`;
    return;
  }
  list.innerHTML = rows
    .map(({ item, idx }) => {
      const checked = thirdPartyPicker.selected.has(item.name.toLowerCase());
      const removeBtn = item.custom
        ? `<button type="button" class="tp-remove-btn" data-tp-remove="${idx}" title="Delete custom app" aria-label="Delete ${escapeHtml(
            item.name
          )}">×</button>`
        : "";
      return `<div class="platform-row ${checked ? "is-selected" : ""}">
        <label class="platform-row-left">
          <input type="checkbox" data-tp-pick="${idx}" ${checked ? "checked" : ""} />
          <span class="platform-row-info">
            <span class="platform-row-title">
              <strong>${escapeHtml(item.name)}</strong>
              ${item.category ? `<span class="surface">${escapeHtml(item.category)}</span>` : ""}
            </span>
            <span class="meta">${escapeHtml(item.vendor)}</span>
          </span>
        </label>
        <div class="tp-row-actions">
          ${removeBtn}
        </div>
      </div>`;
    })
    .join("");
}

async function fetchThirdPartyCatalog() {
  thirdPartyPicker.loading = true;
  renderThirdPartyModalList();
  try {
    const res = await fetch("/api/third-party", { cache: "no-store" });
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error || "Could not load third-party apps");
    thirdPartyPicker.items = (data.apps || []).map((item) => ({
      name: item.name || "",
      vendor: item.vendor || item.name || "",
      category: item.category || "",
      custom: Boolean(item.custom),
      selected: Boolean(item.selected),
    }));
    thirdPartyPicker.selected = new Set(
      thirdPartyPicker.items.filter((item) => item.selected).map((item) => item.name.toLowerCase())
    );
  } catch (error) {
    thirdPartyPicker.items = [];
    thirdPartyPicker.selected = new Set();
    showToast({ message: error.message || "Could not load third-party apps", tone: "error" });
  } finally {
    thirdPartyPicker.loading = false;
    syncThirdPartyModalCategories();
    renderThirdPartyModalList();
  }
}

function openThirdPartyModal() {
  thirdPartyPicker.open = true;
  thirdPartyPicker.query = "";
  thirdPartyPicker.filter = "all";
  thirdPartyPicker.category = "all";
  const searchEl = document.getElementById("tp-modal-search");
  if (searchEl) searchEl.value = "";
  const catEl = document.getElementById("tp-modal-category");
  if (catEl) catEl.value = "all";
  document.querySelectorAll("#tp-modal-filters .chip").forEach((c) => {
    c.classList.toggle("active", c.dataset.tpFilter === "all");
  });
  const modal = document.getElementById("third-party-modal");
  const backdrop = document.getElementById("third-party-modal-backdrop");
  if (modal) {
    modal.hidden = false;
    modal.setAttribute("aria-hidden", "false");
  }
  if (backdrop) backdrop.hidden = false;
  fetchThirdPartyCatalog();
}

function closeThirdPartyModal() {
  thirdPartyPicker.open = false;
  const modal = document.getElementById("third-party-modal");
  const backdrop = document.getElementById("third-party-modal-backdrop");
  if (modal) {
    modal.hidden = true;
    modal.setAttribute("aria-hidden", "true");
  }
  if (backdrop) backdrop.hidden = true;
}

document.getElementById("open-third-party")?.addEventListener("click", openThirdPartyModal);
document.getElementById("third-party-modal-close")?.addEventListener("click", closeThirdPartyModal);
document.getElementById("tp-cancel-btn")?.addEventListener("click", closeThirdPartyModal);
document.getElementById("third-party-modal-backdrop")?.addEventListener("click", closeThirdPartyModal);

document.getElementById("tp-modal-search")?.addEventListener("input", (event) => {
  thirdPartyPicker.query = event.target.value;
  renderThirdPartyModalList();
});

document.getElementById("tp-modal-category")?.addEventListener("change", (event) => {
  thirdPartyPicker.category = event.target.value || "all";
  renderThirdPartyModalList();
});

document.querySelectorAll("#tp-modal-filters .chip").forEach((chip) => {
  chip.addEventListener("click", () => {
    document.querySelectorAll("#tp-modal-filters .chip").forEach((c) => c.classList.remove("active"));
    chip.classList.add("active");
    thirdPartyPicker.filter = chip.dataset.tpFilter;
    renderThirdPartyModalList();
  });
});

document.getElementById("tp-add-form")?.addEventListener("submit", (event) => {
  event.preventDefault();
  const nameInput = document.getElementById("tp-add-name");
  const vendorInput = document.getElementById("tp-add-vendor");
  const name = nameInput?.value?.trim() || "";
  const vendor = vendorInput?.value?.trim() || name;
  if (!name) return;
  const key = name.toLowerCase();
  const existing = thirdPartyPicker.items.find((item) => item.name.toLowerCase() === key);
  if (existing) {
    thirdPartyPicker.selected.add(key);
    showToast({ message: `Selected ${existing.name}`, tone: "ok" });
  } else {
    thirdPartyPicker.items.unshift({ name, vendor, category: "Custom", custom: true, selected: true });
    thirdPartyPicker.selected.add(key);
  }
  if (nameInput) nameInput.value = "";
  if (vendorInput) vendorInput.value = "";
  renderThirdPartyModalList();
  nameInput?.focus();
});

document.getElementById("tp-modal-list")?.addEventListener("change", (event) => {
  const box = event.target.closest("input[data-tp-pick]");
  if (!box) return;
  const idx = Number(box.dataset.tpPick);
  const item = thirdPartyPicker.items[idx];
  if (!item) return;
  const key = item.name.toLowerCase();
  if (box.checked) thirdPartyPicker.selected.add(key);
  else thirdPartyPicker.selected.delete(key);
  box.closest(".platform-row")?.classList.toggle("is-selected", box.checked);
  updateThirdPartyModalCount();
});

document.getElementById("tp-modal-list")?.addEventListener("click", (event) => {
  const btn = event.target.closest("button[data-tp-remove]");
  if (!btn) return;
  const idx = Number(btn.dataset.tpRemove);
  const item = thirdPartyPicker.items[idx];
  if (!item) return;
  thirdPartyPicker.selected.delete(item.name.toLowerCase());
  thirdPartyPicker.items.splice(idx, 1);
  renderThirdPartyModalList();
});

document.getElementById("tp-save-btn")?.addEventListener("click", async () => {
  const btn = document.getElementById("tp-save-btn");
  const selectedApps = thirdPartyPicker.items
    .filter((item) => thirdPartyPicker.selected.has(item.name.toLowerCase()))
    .map((item) => ({ name: item.name, vendor: item.vendor }));
  const prevLabel = btn?.textContent || "Save & scan";
  if (btn) {
    btn.disabled = true;
    btn.textContent = "Checking new apps…";
  }
  try {
    const res = await fetch("/api/third-party", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ thirdParty: selectedApps }),
    });
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error || "Could not save third-party apps");
    closeThirdPartyModal();
    if (state.report && Array.isArray(data.thirdParty)) {
      loadSeq += 1;
      state.report.thirdParty = data.thirdParty;
      if (Array.isArray(data.actNow)) state.report.actNow = data.actNow;
      render(state.report, { preserveScroll: true });
    }
    showToast({
      message:
        data.addedCount > 0
          ? `Added & checked ${data.addedCount} new app${data.addedCount === 1 ? "" : "s"} (${data.thirdParty.length} total)`
          : `Updated to ${data.thirdParty.length} third-party app${data.thirdParty.length === 1 ? "" : "s"}`,
      tone: "ok",
    });
  } catch (error) {
    showToast({ message: error.message || "Could not save third-party apps", tone: "error" });
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = prevLabel;
    }
  }
});

document.getElementById("app-mode-toggle")?.addEventListener("click", (event) => {
  const btn = event.target.closest("[data-app-mode]");
  if (!btn) return;
  setAppMode(btn.dataset.appMode);
});
syncAppModeButtons();

boot();
