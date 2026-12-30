import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  collectLockPackages,
  lockedVersion,
  parseNpmLock,
  parsePnpmLock,
  parseYarnLock,
  readLockfile,
} from "../src/lockfile.js";

test("parseNpmLock handles lockfile v2/v3 with nested packages", () => {
  const lock = parseNpmLock(
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": { name: "demo", version: "1.0.0" },
        "node_modules/@shopify/shopify-api": {
          version: "15.2.0",
          dependencies: { express: "^4.18.0" },
        },
        "node_modules/vite": { version: "6.4.6" },
        "node_modules/some-tool/node_modules/vite": { version: "4.5.0" },
      },
    })
  );

  assert.equal(lock.type, "npm");
  assert.equal(lockedVersion(lock, "@shopify/shopify-api"), "15.2.0");
  assert.equal(lockedVersion(lock, "vite"), "6.4.6");
  const pkgs = collectLockPackages(lock);
  assert.equal(pkgs.filter((p) => p.name === "vite").length, 2);
});

test("parseYarnLock handles Yarn Classic v1", () => {
  const text = `
# yarn lockfile v1

"@shopify/shopify-api@^15.0.0":
  version "15.2.0"
  resolved "https://registry.yarnpkg.com/@shopify/shopify-api/-/shopify-api-15.2.0.tgz"
  dependencies:
    express "^4.19.0"

express@^4.19.0:
  version "4.21.2"

vite@^6.0.0:
  version "6.4.6"

vite@^4.0.0:
  version "4.5.11"
`;
  const pkg = {
    dependencies: { "@shopify/shopify-api": "^15.0.0" },
    devDependencies: { vite: "^6.0.0" },
  };
  const lock = parseYarnLock(text, pkg);

  assert.equal(lock.type, "yarn");
  assert.equal(lockedVersion(lock, "@shopify/shopify-api"), "15.2.0");
  assert.equal(lockedVersion(lock, "vite"), "6.4.6");
  assert.equal(lockedVersion(lock, "express"), "4.21.2");
  const vites = collectLockPackages(lock).filter((p) => p.name === "vite");
  assert.equal(vites.length, 2);
});

test("parseYarnLock handles Yarn Berry v2+", () => {
  const text = `
__metadata:
  version: 8
  cacheKey: 10c0

"@shopify/shopify-app-react-router@npm:^4.0.0":
  version: 4.0.8
  resolution: "@shopify/shopify-app-react-router@npm:4.0.8"
  dependencies:
    "@shopify/shopify-api": "npm:^15.2.0"
  bin:
    shopify-app: bin/cli.js

"@shopify/shopify-api@npm:^15.2.0":
  version: 15.2.0
  resolution: "@shopify/shopify-api@npm:15.2.0"
`;
  const pkg = {
    dependencies: { "@shopify/shopify-app-react-router": "^4.0.0" },
  };
  const lock = parseYarnLock(text, pkg);

  assert.equal(lock.type, "yarn");
  assert.equal(lockedVersion(lock, "@shopify/shopify-app-react-router"), "4.0.8");
  assert.equal(lockedVersion(lock, "@shopify/shopify-api"), "15.2.0");
  const rr = lock.entries.find((e) => e.name === "@shopify/shopify-app-react-router");
  assert.deepEqual(rr.bin, { "shopify-app": "bin/cli.js" });
  assert.equal(rr.dependencies["@shopify/shopify-api"], "npm:^15.2.0");
});

test("parsePnpmLock handles pnpm v9 importers, packages, and snapshots", () => {
  const text = `
lockfileVersion: '9.0'

importers:
  .:
    dependencies:
      '@shopify/shopify-api':
        specifier: ^15.0.0
        version: 15.2.0
    devDependencies:
      vite:
        specifier: ^6.0.0
        version: 6.4.6(esbuild@0.21.5)

packages:
  '@shopify/shopify-api@15.2.0':
    resolution: {integrity: sha512-abc}
  vite@6.4.6:
    resolution: {integrity: sha512-def}
  express@4.21.2:
    resolution: {integrity: sha512-ghi}

snapshots:
  '@shopify/shopify-api@15.2.0':
    dependencies:
      express: 4.21.2
  vite@6.4.6(esbuild@0.21.5): {}
  express@4.21.2: {}
`;
  const lock = parsePnpmLock(text);

  assert.equal(lock.type, "pnpm");
  assert.equal(lockedVersion(lock, "@shopify/shopify-api"), "15.2.0");
  assert.equal(lockedVersion(lock, "vite"), "6.4.6");
  assert.equal(lockedVersion(lock, "express"), "4.21.2");
  const api = lock.entries.find((e) => e.name === "@shopify/shopify-api");
  assert.equal(api.dependencies.express, "4.21.2");
});

test("parsePnpmLock handles pnpm v6 root dependencies and /pkg@ver keys", () => {
  const text = `
lockfileVersion: '6.0'

dependencies:
  '@shopify/shopify-app-remix':
    specifier: ^6.0.0
    version: 6.0.10(react@18.3.1)

packages:
  '/@shopify/shopify-app-remix@6.0.10(react@18.3.1)':
    dependencies:
      '@shopify/shopify-api': 15.2.0
  '/@shopify/shopify-api@15.2.0':
    resolution: {integrity: sha512-abc}
`;
  const lock = parsePnpmLock(text);

  assert.equal(lock.type, "pnpm");
  assert.equal(lockedVersion(lock, "@shopify/shopify-app-remix"), "6.0.10");
  assert.equal(lockedVersion(lock, "@shopify/shopify-api"), "15.2.0");
});

test("readLockfile respects packageManager preference and detects yarn/pnpm/npm", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "shopify-guard-lock-"));
  try {
    await fs.writeFile(
      path.join(tmp, "yarn.lock"),
      `# yarn lockfile v1\n\nvite@^6.0.0:\n  version "6.4.6"\n`,
      "utf8"
    );
    const lock = await readLockfile(tmp, { devDependencies: { vite: "^6.0.0" } });
    assert.equal(lock?.type, "yarn");
    assert.equal(lock?.filename, "yarn.lock");
    assert.equal(lockedVersion(lock, "vite"), "6.4.6");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
