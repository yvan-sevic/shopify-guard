import test from "node:test";
import assert from "node:assert/strict";
import { pickFolderNative } from "../src/folder-picker.js";

test("pickFolderNative on macOS calls osascript and strips trailing slash", async () => {
  let called = null;
  const result = await pickFolderNative("/Users/dev/repos", {
    platform: "darwin",
    skipStat: true,
    execFile: async (cmd, args) => {
      called = { cmd, args };
      return { stdout: "/Users/dev/repos/shopify/\n" };
    },
  });

  assert.equal(called.cmd, "osascript");
  assert.equal(called.args.at(-1), "/Users/dev/repos");
  assert.deepEqual(result, { path: "/Users/dev/repos/shopify", cancelled: false });
});

test("pickFolderNative on macOS treats User canceled as cancelled", async () => {
  const result = await pickFolderNative("/Users/dev/repos", {
    platform: "darwin",
    skipStat: true,
    execFile: async () => {
      const err = new Error("Command failed");
      err.stderr = "execution error: User canceled. (-128)";
      throw err;
    },
  });

  assert.deepEqual(result, { path: null, cancelled: true });
});

test("pickFolderNative on Linux falls back from zenity to kdialog", async () => {
  const seen = [];
  const result = await pickFolderNative("/home/dev/code", {
    platform: "linux",
    skipStat: true,
    env: { DISPLAY: ":0", HOME: "/home/dev" },
    execFile: async (cmd) => {
      seen.push(cmd);
      if (cmd === "zenity") {
        const err = new Error("not found");
        err.code = "ENOENT";
        throw err;
      }
      return { stdout: "/home/dev/code/shopify\n" };
    },
  });

  assert.deepEqual(seen, ["zenity", "kdialog"]);
  assert.deepEqual(result, { path: "/home/dev/code/shopify", cancelled: false });
});

test("pickFolderNative on headless Linux returns unsupported message", async () => {
  const result = await pickFolderNative("/home/dev/code", {
    platform: "linux",
    skipStat: true,
    env: {},
    execFile: async () => {
      throw new Error("should not execute");
    },
  });

  assert.equal(result.unsupported, true);
  assert.equal(result.path, null);
});
