import fs from "node:fs/promises";
import path from "node:path";

export const LOCKFILE_FILES = [
  { type: "npm", filename: "package-lock.json" },
  { type: "pnpm", filename: "pnpm-lock.yaml" },
  { type: "yarn", filename: "yarn.lock" },
];

function stripQuotes(value) {
  const s = String(value ?? "").trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    return s.slice(1, -1);
  }
  return s;
}

function cleanPnpmVersion(raw) {
  if (!raw) return null;
  let value = stripQuotes(raw);
  // Strip peer dependency suffixes: 1.2.3(react@18.2.0) or 1.2.3_react@18.2.0
  const paren = value.indexOf("(");
  if (paren !== -1) value = value.slice(0, paren);
  const underscore = value.indexOf("_");
  if (underscore !== -1) value = value.slice(0, underscore);
  // Handle link:/file:/workspace: or protocol prefixes
  if (/^(link|file|workspace|portal|patch):/i.test(value)) return null;
  const match = value.match(/(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/);
  return match ? match[1] : null;
}

function packageNameFromNpmKey(key) {
  const marker = "node_modules/";
  const index = String(key || "").lastIndexOf(marker);
  if (index === -1) return null;
  return key.slice(index + marker.length);
}

export function parseNpmLock(text) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") return null;

  const entries = [];
  const directVersions = new Map();

  if (raw.packages && typeof raw.packages === "object") {
    for (const [key, entry] of Object.entries(raw.packages)) {
      if (!entry?.version) continue;
      const name = packageNameFromNpmKey(key);
      if (!name) continue;
      const direct = key === `node_modules/${name}`;
      if (direct && !directVersions.has(name)) {
        directVersions.set(name, entry.version);
      }
      entries.push({
        name,
        version: entry.version,
        path: key,
        direct,
        dependencies: entry.dependencies || {},
        optionalDependencies: entry.optionalDependencies || {},
        peerDependencies: entry.peerDependencies || {},
        bin: entry.bin || null,
      });
    }
  } else if (raw.dependencies && typeof raw.dependencies === "object") {
    // Fallback for lockfileVersion 1
    const walkV1 = (deps, prefix) => {
      for (const [name, entry] of Object.entries(deps || {})) {
        if (!entry?.version) continue;
        const lockPath = prefix ? `${prefix}/node_modules/${name}` : `node_modules/${name}`;
        const direct = !prefix;
        if (direct && !directVersions.has(name)) {
          directVersions.set(name, entry.version);
        }
        entries.push({
          name,
          version: entry.version,
          path: lockPath,
          direct,
          dependencies: entry.requires || {},
          optionalDependencies: {},
          peerDependencies: {},
          bin: null,
        });
        if (entry.dependencies && typeof entry.dependencies === "object") {
          walkV1(entry.dependencies, lockPath);
        }
      }
    };
    walkV1(raw.dependencies, "");
  }

  return {
    type: "npm",
    filename: "package-lock.json",
    entries,
    directVersions,
  };
}

function splitYarnHeaderKeys(headerLine) {
  // Split comma-separated descriptors outside quotes, e.g.:
  // "@scope/pkg@^1.0.0", "@scope/pkg@^1.2.0":
  // or "@scope/pkg@npm:^1.0.0, @scope/pkg@npm:^1.2.0":
  const trimmed = headerLine.trim().replace(/:$/, "").trim();
  const keys = [];
  let current = "";
  let quote = null;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (quote) {
      if (ch === "\\" && i + 1 < trimmed.length) {
        current += trimmed[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ",") {
      if (current.trim()) keys.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) keys.push(current.trim());
  // Handle Yarn Berry where the whole comma-separated list is inside one quoted string
  const expanded = [];
  for (const key of keys) {
    if (key.includes(", ")) {
      for (const part of key.split(", ")) {
        if (part.trim()) expanded.push(part.trim());
      }
    } else {
      expanded.push(key);
    }
  }
  return expanded;
}

function parseYarnDescriptor(descriptor) {
  const clean = stripQuotes(descriptor);
  if (!clean || clean === "__metadata") return null;
  const atIndex = clean.startsWith("@") ? clean.indexOf("@", 1) : clean.indexOf("@");
  if (atIndex === -1) return null;
  const name = clean.slice(0, atIndex);
  let range = clean.slice(atIndex + 1);
  // Yarn Berry protocol prefixes like npm:^1.0.0
  const protoMatch = range.match(/^[a-z0-9+.-]+:(.*)$/i);
  const rawRange = range;
  if (protoMatch) range = protoMatch[1];
  return { name, range, rawRange };
}

function attachParentPaths(entries, directVersions) {
  // Build reverse dependency map (childName -> first parentName) to approximate nested `via`
  const parentsByChild = new Map();
  for (const entry of entries) {
    for (const group of [entry.dependencies, entry.optionalDependencies, entry.peerDependencies]) {
      for (const depName of Object.keys(group || {})) {
        if (!parentsByChild.has(depName)) parentsByChild.set(depName, entry.name);
      }
    }
  }

  for (const entry of entries) {
    const directVer = directVersions.get(entry.name);
    if (directVer && directVer === entry.version) {
      entry.direct = true;
      entry.path = `node_modules/${entry.name}`;
    } else if (directVer && directVer !== entry.version) {
      const parent = parentsByChild.get(entry.name);
      entry.direct = false;
      entry.path = parent ? `node_modules/${parent}/node_modules/${entry.name}` : `node_modules/${entry.name}`;
    } else {
      entry.direct = false;
      entry.path = `node_modules/${entry.name}`;
    }
  }
}

export function parseYarnLock(text, pkg = null) {
  if (!text || typeof text !== "string") return null;
  const lines = text.split(/\r?\n/);
  const isBerry = /^__metadata:\s*$/m.test(text);

  const declared = {
    ...(pkg?.devDependencies || {}),
    ...(pkg?.optionalDependencies || {}),
    ...(pkg?.dependencies || {}),
  };

  const blocks = [];
  let current = null;
  let section = null;

  for (const rawLine of lines) {
    if (!rawLine.trim() || rawLine.trim().startsWith("#")) continue;
    const indent = rawLine.length - rawLine.trimStart().length;

    if (indent === 0) {
      const trimmed = rawLine.trim();
      if (trimmed.endsWith(":")) {
        const descriptors = splitYarnHeaderKeys(trimmed)
          .map(parseYarnDescriptor)
          .filter(Boolean);
        if (descriptors.length) {
          current = {
            descriptors,
            version: null,
            dependencies: {},
            optionalDependencies: {},
            peerDependencies: {},
            bin: null,
          };
          blocks.push(current);
        } else {
          current = null;
        }
        section = null;
      } else {
        current = null;
        section = null;
      }
      continue;
    }

    if (!current) continue;
    const trimmed = rawLine.trim();

    if (indent === 2) {
      section = null;
      if (trimmed === "dependencies:" || trimmed === "optionalDependencies:" || trimmed === "peerDependencies:" || trimmed === "bin:") {
        section = trimmed.slice(0, -1);
        continue;
      }
      if (isBerry) {
        const kv = trimmed.match(/^([a-zA-Z0-9_-]+):\s*(.+)$/);
        if (kv && kv[1] === "version") {
          current.version = stripQuotes(kv[2]);
        }
      } else {
        const verMatch = trimmed.match(/^version\s+(.+)$/);
        if (verMatch) {
          current.version = stripQuotes(verMatch[1]);
        }
      }
      continue;
    }

    if (indent >= 4 && section) {
      let depName = null;
      let depVal = null;
      if (isBerry) {
        const kv = trimmed.match(/^("[^"]+"|'[^']+'|[^:]+):\s*(.+)$/);
        if (kv) {
          depName = stripQuotes(kv[1]);
          depVal = stripQuotes(kv[2]);
        }
      } else {
        const kv = trimmed.match(/^("[^"]+"|'[^']+'|\S+)\s+(.+)$/);
        if (kv) {
          depName = stripQuotes(kv[1]);
          depVal = stripQuotes(kv[2]);
        }
      }
      if (depName) {
        if (section === "bin") {
          if (!current.bin) current.bin = {};
          current.bin[depName] = depVal || "";
        } else {
          current[section][depName] = depVal || "*";
        }
      }
    }
  }

  const directVersions = new Map();
  const deduped = new Map();

  for (const block of blocks) {
    if (!block.version) continue;
    const names = [...new Set(block.descriptors.map((d) => d.name))];
    for (const name of names) {
      const key = `${name}@${block.version}`;
      if (!deduped.has(key)) {
        deduped.set(key, {
          name,
          version: block.version,
          path: `node_modules/${name}`,
          direct: false,
          dependencies: { ...block.dependencies },
          optionalDependencies: { ...block.optionalDependencies },
          peerDependencies: { ...block.peerDependencies },
          bin: block.bin ? { ...block.bin } : null,
        });
      }
      const wanted = declared[name];
      if (wanted) {
        const matched = block.descriptors.some(
          (d) => d.name === name && (d.range === wanted || d.rawRange === wanted)
        );
        if (matched && !directVersions.has(name)) {
          directVersions.set(name, block.version);
        }
      }
    }
  }

  const entries = [...deduped.values()];
  // Fallback: if a declared dep wasn't matched by exact range string, pick the first locked entry for that name
  for (const name of Object.keys(declared)) {
    if (!directVersions.has(name)) {
      const first = entries.find((e) => e.name === name);
      if (first) directVersions.set(name, first.version);
    }
  }

  attachParentPaths(entries, directVersions);

  return {
    type: "yarn",
    filename: "yarn.lock",
    entries,
    directVersions,
  };
}

function parsePnpmPackageKey(rawKey) {
  let key = stripQuotes(rawKey).replace(/:$/, "").trim();
  if (!key) return null;
  if (key.startsWith("/")) key = key.slice(1);
  // Strip peer-dep suffix in parens
  const paren = key.indexOf("(");
  if (paren !== -1) key = key.slice(0, paren);
  // v6/v9 format: @scope/name@1.2.3 or name@1.2.3
  const atIndex = key.startsWith("@") ? key.indexOf("@", 1) : key.indexOf("@");
  if (atIndex !== -1) {
    const name = key.slice(0, atIndex);
    const version = cleanPnpmVersion(key.slice(atIndex + 1));
    if (name && version) return { name, version };
  }
  // v5 format: @scope/name/1.2.3 or name/1.2.3
  const slashIndex = key.lastIndexOf("/");
  if (slashIndex > 0) {
    const name = key.slice(0, slashIndex);
    const version = cleanPnpmVersion(key.slice(slashIndex + 1));
    if (name && version) return { name, version };
  }
  return null;
}

export function parsePnpmLock(text, pkg = null) {
  if (!text || typeof text !== "string") return null;
  const lines = text.split(/\r?\n/);

  const directVersions = new Map();
  const entriesByKey = new Map();

  const ensureEntry = (name, version) => {
    const key = `${name}@${version}`;
    if (!entriesByKey.has(key)) {
      entriesByKey.set(key, {
        name,
        version,
        path: `node_modules/${name}`,
        direct: false,
        dependencies: {},
        optionalDependencies: {},
        peerDependencies: {},
        bin: null,
      });
    }
    return entriesByKey.get(key);
  };

  let topSection = null;
  let importerKey = null;
  let depGroup = null;
  let currentDirectPkg = null;
  let currentPkgEntry = null;
  let pkgSubSection = null;

  for (const rawLine of lines) {
    if (!rawLine.trim() || rawLine.trim().startsWith("#")) continue;
    const indent = rawLine.length - rawLine.trimStart().length;
    const trimmed = rawLine.trim();

    if (indent === 0) {
      topSection = trimmed.endsWith(":") ? trimmed.slice(0, -1) : null;
      importerKey = null;
      depGroup = null;
      currentDirectPkg = null;
      currentPkgEntry = null;
      pkgSubSection = null;
      continue;
    }

    // Root-level dependencies / devDependencies / optionalDependencies (pnpm v6 single-package)
    if (topSection === "dependencies" || topSection === "devDependencies" || topSection === "optionalDependencies") {
      if (indent === 2) {
        const kv = trimmed.match(/^("[^"]+"|'[^']+'|[^:]+):\s*(.*)$/);
        if (kv) {
          const name = stripQuotes(kv[1]);
          const val = kv[2].trim();
          currentDirectPkg = name;
          if (val) {
            const ver = cleanPnpmVersion(val);
            if (ver && !directVersions.has(name)) directVersions.set(name, ver);
          }
        }
      } else if (indent === 4 && currentDirectPkg) {
        const kv = trimmed.match(/^version:\s*(.+)$/);
        if (kv) {
          const ver = cleanPnpmVersion(kv[1]);
          if (ver && !directVersions.has(currentDirectPkg)) directVersions.set(currentDirectPkg, ver);
        }
      }
      continue;
    }

    // importers: -> '.': -> dependencies/devDependencies/optionalDependencies (pnpm v9 and workspaces)
    if (topSection === "importers") {
      if (indent === 2 && trimmed.endsWith(":")) {
        importerKey = stripQuotes(trimmed.slice(0, -1));
        depGroup = null;
        currentDirectPkg = null;
        continue;
      }
      if (importerKey !== ".") continue;
      if (indent === 4 && trimmed.endsWith(":")) {
        const group = trimmed.slice(0, -1);
        depGroup =
          group === "dependencies" || group === "devDependencies" || group === "optionalDependencies"
            ? group
            : null;
        currentDirectPkg = null;
        continue;
      }
      if (!depGroup) continue;
      if (indent === 6) {
        const kv = trimmed.match(/^("[^"]+"|'[^']+'|[^:]+):\s*(.*)$/);
        if (kv) {
          const name = stripQuotes(kv[1]);
          const val = kv[2].trim();
          currentDirectPkg = name;
          if (val) {
            const ver = cleanPnpmVersion(val);
            if (ver && !directVersions.has(name)) directVersions.set(name, ver);
          }
        }
      } else if (indent === 8 && currentDirectPkg) {
        const kv = trimmed.match(/^version:\s*(.+)$/);
        if (kv) {
          const ver = cleanPnpmVersion(kv[1]);
          if (ver && !directVersions.has(currentDirectPkg)) directVersions.set(currentDirectPkg, ver);
        }
      }
      continue;
    }

    // packages: (v5/v6/v9) and snapshots: (v9 dependency graph)
    if (topSection === "packages" || topSection === "snapshots") {
      if (indent === 2) {
        const keyPart = trimmed.replace(/:(\s*\{\})?$/, "");
        const parsed = parsePnpmPackageKey(keyPart);
        currentPkgEntry = parsed ? ensureEntry(parsed.name, parsed.version) : null;
        pkgSubSection = null;
        continue;
      }
      if (!currentPkgEntry) continue;
      if (indent === 4) {
        if (
          trimmed === "dependencies:" ||
          trimmed === "optionalDependencies:" ||
          trimmed === "peerDependencies:"
        ) {
          pkgSubSection = trimmed.slice(0, -1);
        } else {
          pkgSubSection = null;
        }
        continue;
      }
      if (indent === 6 && pkgSubSection) {
        const kv = trimmed.match(/^("[^"]+"|'[^']+'|[^:]+):\s*(.*)$/);
        if (kv) {
          const depName = stripQuotes(kv[1]);
          const depVer = stripQuotes(kv[2]);
          if (depName) currentPkgEntry[pkgSubSection][depName] = depVer || "*";
        }
      }
    }
  }

  const entries = [...entriesByKey.values()];

  // Fallback for direct versions if not already populated from importers/root deps
  const declared = {
    ...(pkg?.devDependencies || {}),
    ...(pkg?.optionalDependencies || {}),
    ...(pkg?.dependencies || {}),
  };
  for (const name of Object.keys(declared)) {
    if (!directVersions.has(name)) {
      const first = entries.find((e) => e.name === name);
      if (first) directVersions.set(name, first.version);
    }
  }

  attachParentPaths(entries, directVersions);

  return {
    type: "pnpm",
    filename: "pnpm-lock.yaml",
    entries,
    directVersions,
  };
}

function preferredLockOrder(pkg) {
  const pm = String(pkg?.packageManager || "").toLowerCase();
  if (pm.startsWith("pnpm@")) {
    return [
      { type: "pnpm", filename: "pnpm-lock.yaml" },
      { type: "npm", filename: "package-lock.json" },
      { type: "yarn", filename: "yarn.lock" },
    ];
  }
  if (pm.startsWith("yarn@")) {
    return [
      { type: "yarn", filename: "yarn.lock" },
      { type: "npm", filename: "package-lock.json" },
      { type: "pnpm", filename: "pnpm-lock.yaml" },
    ];
  }
  return LOCKFILE_FILES;
}

export async function readLockfile(repoPath, pkg = null) {
  for (const candidate of preferredLockOrder(pkg)) {
    const filePath = path.join(repoPath, candidate.filename);
    let text;
    try {
      text = await fs.readFile(filePath, "utf8");
    } catch {
      continue;
    }
    if (!text) continue;
    if (candidate.type === "npm") {
      const parsed = parseNpmLock(text);
      if (parsed) return parsed;
    } else if (candidate.type === "yarn") {
      const parsed = parseYarnLock(text, pkg);
      if (parsed) return parsed;
    } else if (candidate.type === "pnpm") {
      const parsed = parsePnpmLock(text, pkg);
      if (parsed) return parsed;
    }
  }
  return null;
}

export function lockedVersion(lock, packageName) {
  if (!lock) return null;
  if (lock.directVersions instanceof Map && lock.directVersions.has(packageName)) {
    return lock.directVersions.get(packageName);
  }
  if (Array.isArray(lock.entries)) {
    const direct = lock.entries.find((e) => e.name === packageName && e.direct);
    if (direct) return direct.version;
    const any = lock.entries.find((e) => e.name === packageName);
    return any?.version || null;
  }
  // Legacy raw npm lockfile object fallback
  if (lock.packages) {
    return lock.packages[`node_modules/${packageName}`]?.version || null;
  }
  return null;
}

export function collectLockPackages(lock) {
  if (!lock) return [];
  if (Array.isArray(lock.entries)) {
    return lock.entries.map((entry) => ({
      name: entry.name,
      version: entry.version,
      path: entry.path,
    }));
  }
  // Legacy raw npm lockfile object fallback
  const items = [];
  if (!lock.packages) return items;
  for (const [key, entry] of Object.entries(lock.packages)) {
    if (!entry?.version) continue;
    const name = packageNameFromNpmKey(key);
    if (!name) continue;
    items.push({ name, version: entry.version, path: key });
  }
  return items;
}

export function packageManagerCommands(lockType) {
  if (lockType === "yarn") {
    return {
      lockfile: "yarn.lock",
      install: "yarn install",
      add: (pkgSpec) => `yarn add ${pkgSpec}`,
      audit: "yarn audit",
      auditFix: "yarn upgrade",
    };
  }
  if (lockType === "pnpm") {
    return {
      lockfile: "pnpm-lock.yaml",
      install: "pnpm install",
      add: (pkgSpec) => `pnpm add ${pkgSpec}`,
      audit: "pnpm audit",
      auditFix: "pnpm audit --fix",
    };
  }
  return {
    lockfile: "package-lock.json",
    install: "npm install",
    add: (pkgSpec) => `npm install ${pkgSpec}`,
    audit: "npm audit",
    auditFix: "npm audit fix",
  };
}
