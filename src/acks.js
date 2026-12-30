import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(ROOT, "..", "data");
const ACKS_FILE = path.join(DATA_DIR, "acks.json");
const ACK_ID = /^(hmac|issue|vendor|flag):[a-z0-9][a-z0-9._-]{0,120}$/;

export function isAckId(value) {
  return typeof value === "string" && ACK_ID.test(value);
}

function slugId(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 100);
}

export function ensureFindingIds(apps) {
  for (const app of apps || []) {
    const seen = new Map();
    for (const finding of app.findings || []) {
      if (isAckId(finding.id)) continue;
      let id = `issue:${slugId(finding.title) || "finding"}`;
      const count = seen.get(id) || 0;
      seen.set(id, count + 1);
      if (count) id = `${id}-${count + 1}`;
      finding.id = id;
    }
  }
}

export async function readAcks() {
  try {
    const raw = JSON.parse(await fs.readFile(ACKS_FILE, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const acks = {};
    for (const [id, checked] of Object.entries(raw)) {
      if (isAckId(id) && checked) acks[id] = true;
    }
    return acks;
  } catch {
    return {};
  }
}

let writeChain = Promise.resolve();

async function writeAcksNow(ids, checked) {
  const list = [...new Set(ids)];
  if (!list.length || list.some((id) => !isAckId(id))) {
    throw new Error("Unknown acknowledgement id");
  }
  const acks = await readAcks();
  for (const id of list) {
    if (checked) acks[id] = true;
    else delete acks[id];
  }
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(ACKS_FILE, JSON.stringify(acks, null, 2));
  return acks;
}

export function writeAcks(ids, checked) {
  const run = writeChain.then(() => writeAcksNow(ids, checked));
  writeChain = run.catch(() => {});
  return run;
}

export async function writeAck(id, checked) {
  return writeAcks([id], checked);
}

export function applyAcks(apps, acks) {
  for (const app of apps || []) {
    for (const finding of app.findings || []) {
      if (finding.id && acks[finding.id]) finding.acknowledged = true;
    }
  }
}
