import fs from "node:fs/promises";
import path from "node:path";
import { builtinModules } from "node:module";

const SOURCE_EXTS = [".js", ".mjs", ".cjs", ".ts", ".jsx", ".tsx", ".mts", ".cts"];
const RESOLVE_EXTS = [...SOURCE_EXTS, ".json"];
const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "build",
  "dist",
  ".cache",
  ".next",
  ".remix",
  ".react-router",
  "coverage",
]);
const BUILTIN = new Set([
  ...builtinModules,
  ...builtinModules.map((name) => name.replace(/^node:/, "")),
]);
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_PACKAGE_FILES = 400;
const textCache = new Map();
const jsonCache = new Map();
const fileCache = new Map();
const resolveCache = new Map();

function resetCaches() {
  textCache.clear();
  jsonCache.clear();
  fileCache.clear();
  resolveCache.clear();
}

function visitKey(filePath) {
  const resolved = path.resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isBuiltin(specifier) {
  const name = specifier.startsWith("node:") ? specifier.slice(5) : specifier;
  return BUILTIN.has(name) || BUILTIN.has(name.split("/")[0]);
}

function packageNameFromFile(filePath) {
  const parts = String(filePath || "").split(/[/\\]/);
  const index = parts.lastIndexOf("node_modules");
  if (index === -1 || index === parts.length - 1) return null;
  const first = parts[index + 1];
  if (!first) return null;
  if (first.startsWith("@")) {
    return parts[index + 2] ? `${first}/${parts[index + 2]}` : first;
  }
  return first;
}

export function packageNameFromSpecifier(specifier) {
  if (!specifier || typeof specifier !== "string") return null;
  const clean = specifier.split("?")[0].split("#")[0];
  if (!clean || clean.startsWith(".") || clean.startsWith("/") || clean.startsWith("data:") || clean.startsWith("file:")) {
    return null;
  }
  if (clean.startsWith("node:") || isBuiltin(clean)) return null;
  if (clean.startsWith("#")) return null;
  if (clean.startsWith("@")) {
    const parts = clean.split("/");
    return parts.length >= 2 && parts[1] ? `${parts[0]}/${parts[1]}` : null;
  }
  return clean.split("/")[0] || null;
}

function stripQuery(specifier) {
  return String(specifier || "").split("?")[0];
}

async function readText(filePath) {
  const key = visitKey(filePath);
  if (textCache.has(key)) return textCache.get(key);
  try {
    const text = await fs.readFile(filePath, "utf8");
    textCache.set(key, text);
    return text;
  } catch {
    textCache.set(key, null);
    return null;
  }
}

async function readJson(filePath) {
  const key = visitKey(filePath);
  if (jsonCache.has(key)) return jsonCache.get(key);
  const text = await readText(filePath);
  if (!text) {
    jsonCache.set(key, null);
    return null;
  }
  try {
    const value = JSON.parse(text);
    jsonCache.set(key, value);
    return value;
  } catch {
    jsonCache.set(key, null);
    return null;
  }
}

async function exists(filePath) {
  return (await isFile(filePath)) || (await isDirectory(filePath));
}

async function isDirectory(filePath) {
  const key = `dir:${visitKey(filePath)}`;
  if (fileCache.has(key)) return fileCache.get(key);
  try {
    const value = (await fs.stat(filePath)).isDirectory();
    fileCache.set(key, value);
    return value;
  } catch {
    fileCache.set(key, false);
    return false;
  }
}

async function isFile(filePath) {
  const key = visitKey(filePath);
  if (fileCache.has(key)) return fileCache.get(key);
  try {
    const value = (await fs.stat(filePath)).isFile();
    fileCache.set(key, value);
    return value;
  } catch {
    fileCache.set(key, false);
    return false;
  }
}

function tokenize(source) {
  const tokens = [];
  const text = String(source || "");
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f") {
      i += 1;
      continue;
    }
    if (c === "/" && text[i + 1] === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\n") i += 1;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
      i = Math.min(text.length, i + 2);
      continue;
    }
    if (c === "'" || c === '"') {
      const quote = c;
      i += 1;
      let value = "";
      while (i < text.length) {
        if (text[i] === "\\") {
          value += text[i + 1] || "";
          i += 2;
          continue;
        }
        if (text[i] === quote) {
          i += 1;
          break;
        }
        value += text[i];
        i += 1;
      }
      tokens.push({ type: "string", value });
      continue;
    }
    if (c === "`") {
      i += 1;
      let value = "";
      let interpolated = false;
      while (i < text.length) {
        if (text[i] === "\\") {
          value += text[i + 1] || "";
          i += 2;
          continue;
        }
        if (text[i] === "`") {
          i += 1;
          break;
        }
        if (text[i] === "$" && text[i + 1] === "{") {
          interpolated = true;
          i += 2;
          let depth = 1;
          while (i < text.length && depth) {
            if (text[i] === "{") depth += 1;
            else if (text[i] === "}") depth -= 1;
            i += 1;
          }
          continue;
        }
        value += text[i];
        i += 1;
      }
      tokens.push({ type: interpolated ? "template" : "string", value: interpolated ? null : value });
      continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      let value = c;
      i += 1;
      while (i < text.length && /[A-Za-z0-9_$]/.test(text[i])) {
        value += text[i];
        i += 1;
      }
      tokens.push({ type: "ident", value });
      continue;
    }
    tokens.push({ type: "punct", value: c });
    i += 1;
  }
  return tokens;
}

export function extractModuleRefs(source) {
  const tokens = tokenize(source);
  const specifiers = [];
  let dynamic = false;

  const pushSpecifier = (value) => {
    if (value) specifiers.push(value);
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.type !== "ident") continue;

    if (token.value === "require" || token.value === "import") {
      const next = tokens[i + 1];
      if (token.value === "import" && next?.type === "punct" && next.value === ".") continue;
      if (next?.type === "punct" && next.value === "(") {
        const arg = tokens[i + 2];
        if (arg?.type === "string") pushSpecifier(arg.value);
        else dynamic = true;
        continue;
      }
      if (token.value === "require") continue;

      if (next?.type === "string") {
        pushSpecifier(next.value);
        continue;
      }
      for (let j = i + 1; j < tokens.length; j += 1) {
        const current = tokens[j];
        if (current.type === "punct" && current.value === ";") break;
        if (current.type === "ident" && current.value === "from" && tokens[j + 1]?.type === "string") {
          pushSpecifier(tokens[j + 1].value);
          break;
        }
        if (current.type === "ident" && (current.value === "import" || current.value === "export")) break;
      }
      continue;
    }

    if (token.value === "export") {
      for (let j = i + 1; j < tokens.length; j += 1) {
        const current = tokens[j];
        if (current.type === "punct" && current.value === ";") break;
        if (current.type === "ident" && current.value === "from" && tokens[j + 1]?.type === "string") {
          pushSpecifier(tokens[j + 1].value);
          break;
        }
        if (current.type === "ident" && (current.value === "import" || current.value === "export")) break;
      }
    }
  }

  for (let i = 0; i < tokens.length - 3; i += 1) {
    if (
      tokens[i].type === "ident" &&
      tokens[i].value === "require" &&
      tokens[i + 1]?.value === "." &&
      tokens[i + 2]?.type === "ident" &&
      tokens[i + 2].value === "resolve" &&
      tokens[i + 3]?.value === "("
    ) {
      const arg = tokens[i + 4];
      if (arg?.type === "string") pushSpecifier(arg.value);
      else dynamic = true;
    }
  }

  return { specifiers, dynamic };
}

function exportTarget(value) {
  if (!value) return null;
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    for (const item of value) {
      const target = exportTarget(item);
      if (target) return target;
    }
    return null;
  }
  if (typeof value === "object") {
    return (
      exportTarget(value.import) ||
      exportTarget(value.require) ||
      exportTarget(value.node) ||
      exportTarget(value.default) ||
      exportTarget(value["."]) ||
      exportTarget(Object.values(value)[0])
    );
  }
  return null;
}

function packageExportPath(pkgJson, subpath) {
  const exportsField = pkgJson?.exports;
  if (!exportsField) return null;
  if (typeof exportsField === "string") return subpath ? null : exportsField;
  if (typeof exportsField !== "object") return null;
  if (!subpath) {
    return exportTarget(exportsField["."] ?? (exportsField.import || exportsField.require || exportsField.default ? exportsField : null));
  }
  const key = `./${subpath}`;
  if (exportsField[key]) return exportTarget(exportsField[key]);
  for (const [pattern, target] of Object.entries(exportsField)) {
    if (!pattern.includes("*")) continue;
    const [prefix, suffix] = pattern.split("*");
    if (key.startsWith(prefix) && key.endsWith(suffix || "")) {
      const matched = key.slice(prefix.length, suffix ? key.length - suffix.length : undefined);
      const resolved = exportTarget(target);
      return resolved ? resolved.replace("*", matched) : null;
    }
  }
  return null;
}

async function resolveAsFile(basePath) {
  const key = visitKey(basePath);
  if (resolveCache.has(key)) return resolveCache.get(key);
  let resolved = null;
  if (await isFile(basePath)) resolved = basePath;
  if (!resolved) {
    for (const ext of RESOLVE_EXTS) {
      if (await isFile(basePath + ext)) {
        resolved = basePath + ext;
        break;
      }
    }
  }
  if (!resolved) {
    for (const ext of RESOLVE_EXTS) {
      const indexPath = path.join(basePath, `index${ext}`);
      if (await isFile(indexPath)) {
        resolved = indexPath;
        break;
      }
    }
  }
  if (!resolved && basePath.endsWith(".js")) {
    const tsGuess = basePath.slice(0, -3);
    for (const ext of [".ts", ".tsx", ".jsx"]) {
      if (await isFile(tsGuess + ext)) {
        resolved = tsGuess + ext;
        break;
      }
    }
  }
  resolveCache.set(key, resolved);
  return resolved;
}

async function findNodeModulesPackage(fromFile, packageName) {
  let dir = path.dirname(fromFile);
  while (true) {
    const candidate = path.join(dir, "node_modules", packageName);
    if (await exists(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

async function resolvePackageFile(fromFile, specifier) {
  const clean = stripQuery(specifier);
  const packageName = packageNameFromSpecifier(clean);
  if (!packageName) return null;
  const packageDir = await findNodeModulesPackage(fromFile, packageName);
  if (!packageDir) return { packageDir: null, file: null, packageName };
  const subpath = clean === packageName ? "" : clean.slice(packageName.length + 1);
  const pkgJson = (await readJson(path.join(packageDir, "package.json"))) || {};
  const exportPath = packageExportPath(pkgJson, subpath);
  const candidates = [];
  if (exportPath) candidates.push(path.join(packageDir, exportPath));
  if (subpath) candidates.push(path.join(packageDir, subpath));
  else {
    if (pkgJson.module) candidates.push(path.join(packageDir, pkgJson.module));
    if (pkgJson.main) candidates.push(path.join(packageDir, pkgJson.main));
    candidates.push(path.join(packageDir, "index.js"));
  }
  for (const candidate of candidates) {
    const resolved = await resolveAsFile(candidate);
    if (resolved) return { packageDir, file: resolved, packageName };
  }
  return { packageDir, file: null, packageName };
}

function applyTsPath(specifier, tsconfig, repoPath) {
  const paths = tsconfig?.compilerOptions?.paths;
  const baseUrl = tsconfig?.compilerOptions?.baseUrl
    ? path.resolve(repoPath, tsconfig.compilerOptions.baseUrl)
    : repoPath;
  if (!paths) {
    if (specifier.startsWith("~/")) return path.join(repoPath, "app", specifier.slice(2));
    return null;
  }
  for (const [pattern, targets] of Object.entries(paths)) {
    const targetList = Array.isArray(targets) ? targets : [targets];
    if (pattern.endsWith("/*")) {
      const prefix = pattern.slice(0, -1);
      if (!specifier.startsWith(prefix) && specifier !== pattern.slice(0, -2)) continue;
      const rest = specifier.startsWith(prefix) ? specifier.slice(prefix.length) : "";
      for (const target of targetList) {
        const mapped = target.endsWith("/*") ? target.slice(0, -1) + rest : target;
        return path.resolve(baseUrl, mapped);
      }
    } else if (specifier === pattern) {
      return path.resolve(baseUrl, targetList[0]);
    }
  }
  if (specifier.startsWith("~/")) return path.join(repoPath, "app", specifier.slice(2));
  return null;
}

async function resolveFirstParty(fromFile, specifier, repoPath, tsconfig) {
  const clean = stripQuery(specifier);
  if (clean.startsWith(".") || clean.startsWith("/")) {
    const base = clean.startsWith("/") ? path.join(repoPath, clean) : path.resolve(path.dirname(fromFile), clean);
    return resolveAsFile(base);
  }
  const mapped = applyTsPath(clean, tsconfig, repoPath);
  if (mapped) return resolveAsFile(mapped);
  return null;
}

async function collectFiles(dir, files, depth = 0) {
  if (depth > 8) return;
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectFiles(full, files, depth + 1);
      continue;
    }
    if (!entry.isFile()) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (SOURCE_EXTS.includes(ext)) files.push(full);
  }
}

function scriptCommands(command) {
  return String(command || "")
    .split(/&&|\|\||;|\n/)
    .map((part) => part.trim())
    .filter(Boolean);
}

async function expandNpmScripts(pkg, names, seen = new Set()) {
  const commands = [];
  for (const name of names) {
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const command = pkg?.scripts?.[name];
    if (!command) continue;
    commands.push(command);
    for (const match of String(command).matchAll(/\bnpm\s+run(?:-script)?\s+([^\s&|;]+)/g)) {
      commands.push(...(await expandNpmScripts(pkg, [match[1]], seen)));
    }
  }
  return commands;
}

function indexLockfile(lock) {
  const byName = new Map();
  const bins = new Map();
  if (!lock) return { byName, bins };

  const addEntry = (name, entry) => {
    if (!name || !entry) return;
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push(entry);
    if (!entry.bin) return;
    const declared = typeof entry.bin === "string" ? { [name.split("/").pop()]: entry.bin } : entry.bin;
    for (const binName of Object.keys(declared || {})) {
      if (!bins.has(binName)) bins.set(binName, name);
    }
  };

  if (Array.isArray(lock.entries)) {
    for (const entry of lock.entries) {
      addEntry(entry.name, entry);
    }
    return { byName, bins };
  }

  if (!lock.packages) return { byName, bins };
  for (const [key, entry] of Object.entries(lock.packages)) {
    if (!entry) continue;
    addEntry(packageNameFromLockKey(key), entry);
  }
  return { byName, bins };
}

function lockDependencyNames(lockIndex, packageName) {
  const names = new Set();
  for (const entry of lockIndex.byName.get(packageName) || []) {
    for (const group of [entry.dependencies, entry.optionalDependencies, entry.peerDependencies]) {
      for (const name of Object.keys(group || {})) names.add(name);
    }
  }
  return names;
}

function packageNameFromBinShim(text) {
  const source = String(text || "").replace(/\\/g, "/");
  const match =
    source.match(/\.\.\/(@[^/"'\s]+\/[^/"'\s]+|[^/"'\s]+)/) ||
    source.match(/node_modules\/(@[^/"'\s]+\/[^/"'\s]+|[^/"'\s]+)/i);
  if (!match) return null;
  const name = match[1];
  return name === ".bin" ? null : name;
}

async function resolveBinPackage(repoPath, binName, lockIndex) {
  const binDir = path.join(repoPath, "node_modules", ".bin");
  for (const candidate of [path.join(binDir, `${binName}.cmd`), path.join(binDir, binName), path.join(binDir, `${binName}.ps1`)]) {
    const text = await readText(candidate);
    const name = packageNameFromBinShim(text);
    if (name && name !== ".bin") return name;
  }
  return lockIndex.bins.get(binName) || null;
}

function packageNameFromLockKey(key) {
  const marker = "node_modules/";
  const index = String(key || "").lastIndexOf(marker);
  if (index === -1) return null;
  return key.slice(index + marker.length);
}

async function addExisting(entrypoints, filePath) {
  const resolved = await resolveAsFile(filePath);
  if (resolved) entrypoints.add(resolved);
}

async function findEntrypoints(repoPath, pkg, lockIndex) {
  const entrypoints = new Set();
  const pkgRoot = repoPath;

  const addField = async (value) => {
    if (typeof value === "string") await addExisting(entrypoints, path.join(pkgRoot, value));
  };

  await addField(pkg?.main);
  await addField(pkg?.module);
  if (typeof pkg?.browser === "string") await addField(pkg.browser);
  if (typeof pkg?.bin === "string") await addField(pkg.bin);
  else if (pkg?.bin && typeof pkg.bin === "object") {
    for (const value of Object.values(pkg.bin)) await addField(value);
  }
  const exportMain = exportTarget(pkg?.exports);
  if (exportMain) await addField(exportMain);

  for (const name of ["index", "server", "app", "main"]) {
    for (const ext of SOURCE_EXTS) {
      await addExisting(entrypoints, path.join(pkgRoot, `${name}${ext}`));
    }
  }

  const appDir = path.join(pkgRoot, "app");
  if (await exists(appDir)) {
    for (const base of ["entry.client", "entry.server", "root", "routes"]) {
      for (const ext of SOURCE_EXTS) {
        await addExisting(entrypoints, path.join(appDir, `${base}${ext}`));
      }
    }
    const routeFiles = [];
    await collectFiles(path.join(appDir, "routes"), routeFiles);
    for (const file of routeFiles) entrypoints.add(file);
  }

  for (const config of [
    "vite.config",
    "remix.config",
    "react-router.config",
  ]) {
    for (const ext of SOURCE_EXTS) {
      await addExisting(entrypoints, path.join(pkgRoot, `${config}${ext}`));
    }
  }

  const extensionsDir = path.join(pkgRoot, "extensions");
  if (await exists(extensionsDir)) {
    let extensions = [];
    try {
      extensions = await fs.readdir(extensionsDir, { withFileTypes: true });
    } catch {
      extensions = [];
    }
    for (const entry of extensions) {
      if (!entry.isDirectory()) continue;
      const assetFiles = [];
      await collectFiles(path.join(extensionsDir, entry.name, "assets"), assetFiles);
      for (const file of assetFiles) entrypoints.add(file);
      const srcFiles = [];
      await collectFiles(path.join(extensionsDir, entry.name, "src"), srcFiles);
      for (const file of srcFiles) entrypoints.add(file);
    }
  }

  const runtimeCommands = await expandNpmScripts(pkg, ["start", "docker-start", "build"]);
  const binPackages = new Set();
  for (const command of runtimeCommands) {
    for (const part of scriptCommands(command)) {
      const tokens = part.split(/\s+/).filter(Boolean).map((token) => token.replace(/^["']|["']$/g, ""));
      if (!tokens.length) continue;
      if (tokens[0] === "npm" || tokens[0] === "npx") {
        const binName = tokens[0] === "npx" ? tokens[1] : tokens[1] === "exec" ? tokens[2] : null;
        if (binName && !binName.startsWith("-")) {
          const binPackage = await resolveBinPackage(pkgRoot, binName, lockIndex);
          if (binPackage) binPackages.add(binPackage);
        }
        continue;
      }
      if (tokens[0] === "node" || tokens[0] === "nodejs") {
        const file = tokens[1];
        if (file && !file.startsWith("-")) await addExisting(entrypoints, path.join(pkgRoot, file));
        continue;
      }
      if (/\.(cjs|mjs|js|ts|jsx|tsx)$/.test(tokens[0]) || tokens[0].startsWith("./") || tokens[0].startsWith(".\\")) {
        await addExisting(entrypoints, path.join(pkgRoot, tokens[0]));
        continue;
      }
      if (!tokens[0].startsWith("-")) {
        const binPackage = await resolveBinPackage(pkgRoot, tokens[0], lockIndex);
        if (binPackage) binPackages.add(binPackage);
      }
      for (const token of tokens.slice(1)) {
        if (/\.(cjs|mjs|js|ts|jsx|tsx)$/.test(token) || token.startsWith("./") || token.startsWith(".\\")) {
          await addExisting(entrypoints, path.join(pkgRoot, token));
        }
      }
    }
  }

  return { entrypoints: [...entrypoints], binPackages };
}

async function readSource(filePath) {
  try {
    const stat = await fs.stat(filePath);
    if (stat.size > MAX_FILE_BYTES) return { text: null, tooLarge: true };
    return { text: await fs.readFile(filePath, "utf8"), tooLarge: false };
  } catch {
    return { text: null, tooLarge: false };
  }
}

export async function analyzeUsedPackages(repoPath, pkg, lock) {
  resetCaches();
  const used = new Set();
  if (!pkg) return { used, undetermined: true };

  const lockIndex = indexLockfile(lock);
  let tsconfig = (await readJson(path.join(repoPath, "tsconfig.json"))) || (await readJson(path.join(repoPath, "jsconfig.json")));
  const { entrypoints, binPackages } = await findEntrypoints(repoPath, pkg, lockIndex);
  for (const name of binPackages) used.add(name);

  if (!entrypoints.length && !binPackages.size) {
    return { used, undetermined: true };
  }

  const queuedFiles = [];
  const seenFiles = new Set();
  const walkedPackages = new Set();
  const packageFileCount = new Map();
  let firstPartyDynamic = false;
  let walkedFirstParty = false;

  const enqueueFile = (filePath) => {
    if (!filePath) return;
    const key = visitKey(filePath);
    if (seenFiles.has(key)) return;
    seenFiles.add(key);
    queuedFiles.push(filePath);
  };

  for (const file of entrypoints) enqueueFile(file);

  const markUsed = (name) => {
    if (name) used.add(name);
  };

  const enqueuePackage = async (fromFile, specifier) => {
    const packageName = packageNameFromSpecifier(specifier);
    if (!packageName) return;
    markUsed(packageName);
    const resolved = await resolvePackageFile(fromFile, specifier);
    if (resolved?.file) {
      enqueueFile(resolved.file);
      return;
    }
    if (walkedPackages.has(packageName)) return;
    walkedPackages.add(packageName);
    for (const dep of lockDependencyNames(lockIndex, packageName)) markUsed(dep);
  };

  const rootEntry = entrypoints[0] || path.join(repoPath, "package.json");
  for (const name of binPackages) {
    await enqueuePackage(rootEntry, name);
  }

  while (queuedFiles.length) {
    const filePath = queuedFiles.pop();
    const inNodeModules = filePath.split(/[/\\]/).includes("node_modules");
    if (inNodeModules) {
      const pkgName = [...used].find((name) => filePath.includes(`${path.sep}node_modules${path.sep}${name.replace("/", path.sep)}`));
      if (pkgName) {
        const count = (packageFileCount.get(pkgName) || 0) + 1;
        packageFileCount.set(pkgName, count);
        if (count > MAX_PACKAGE_FILES) {
          for (const dep of lockDependencyNames(lockIndex, pkgName)) markUsed(dep);
          continue;
        }
      }
    } else {
      walkedFirstParty = true;
    }

    const ext = path.extname(filePath).toLowerCase();
    if (ext === ".json") continue;
    const { text, tooLarge } = await readSource(filePath);
    if (tooLarge) {
      if (inNodeModules) {
        const packageName = packageNameFromFile(filePath);
        if (packageName) {
          for (const dep of lockDependencyNames(lockIndex, packageName)) markUsed(dep);
        }
      } else {
        return { used, undetermined: true };
      }
      continue;
    }
    if (text == null) {
      if (!inNodeModules) return { used, undetermined: true };
      continue;
    }

    const { specifiers, dynamic } = extractModuleRefs(text);
    if (dynamic && !inNodeModules) firstPartyDynamic = true;
    if (dynamic && inNodeModules) {
      const owner = packageNameFromFile(filePath);
      if (owner) {
        for (const dep of lockDependencyNames(lockIndex, owner)) markUsed(dep);
      }
    }

    for (const specifier of specifiers) {
      const clean = stripQuery(specifier);
      if (!clean || clean.startsWith("node:") || isBuiltin(clean)) continue;
      if (clean.startsWith(".") || clean.startsWith("/") || clean.startsWith("~/") || applyTsPath(clean, tsconfig, repoPath)) {
        const resolved = await resolveFirstParty(filePath, specifier, repoPath, tsconfig);
        if (resolved) enqueueFile(resolved);
        continue;
      }
      if (clean.startsWith("#")) continue;
      const packageName = packageNameFromSpecifier(clean);
      if (!packageName) continue;
      await enqueuePackage(filePath, clean);
    }
  }

  if (firstPartyDynamic || !walkedFirstParty) {
    return { used, undetermined: true };
  }

  let grew = true;
  while (grew) {
    grew = false;
    for (const name of [...used]) {
      if (walkedPackages.has(`lock:${name}`)) continue;
      const packageDir = path.join(repoPath, "node_modules", name);
      if (await exists(packageDir)) continue;
      walkedPackages.add(`lock:${name}`);
      for (const dep of lockDependencyNames(lockIndex, name)) {
        if (!used.has(dep)) {
          used.add(dep);
          grew = true;
        }
      }
    }
  }

  return { used, undetermined: false };
}

export function filterUsedDirectDeps(directDeps, usage) {
  if (!usage || usage.undetermined) return directDeps || [];
  return (directDeps || []).filter((dep) => usage.used.has(dep.name));
}
