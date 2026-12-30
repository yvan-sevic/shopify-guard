import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildReport } from "./report.js";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const primary = path.join(ROOT, "..", "config", "inventory.json");
const fallback = path.join(ROOT, "..", "config", "inventory.example.json");

let inventory;
try {
  inventory = JSON.parse(await fs.readFile(primary, "utf8"));
} catch {
  inventory = JSON.parse(await fs.readFile(fallback, "utf8"));
}

const report = await buildReport(inventory);
console.log(JSON.stringify(report, null, 2));
