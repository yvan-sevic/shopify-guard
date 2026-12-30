import fs from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

async function existingDir(dirPath) {
  if (!dirPath) return null;
  try {
    const stat = await fs.stat(dirPath);
    return stat.isDirectory() ? dirPath : null;
  } catch {
    return null;
  }
}

function normalizePickedPath(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return null;
  // Keep "/" or "C:\" intact, strip trailing slash elsewhere
  if (trimmed.length > 1 && /[\\/]$/.test(trimmed) && !/^[A-Za-z]:[\\/]$/.test(trimmed)) {
    return trimmed.slice(0, -1);
  }
  return trimmed;
}

export async function pickFolderNative(initialPath, options = {}) {
  const platform = options.platform || process.platform;
  const runExec = options.execFile || execFileAsync;
  const env = options.env || process.env;
  const startDir = options.skipStat ? (initialPath || null) : await existingDir(initialPath);

  if (platform === "win32") {
    const script = [
      "Add-Type -AssemblyName System.Windows.Forms",
      "$dialog = New-Object System.Windows.Forms.FolderBrowserDialog",
      "$dialog.Description = 'Select your repositories folder'",
      startDir ? `$dialog.SelectedPath = '${String(startDir).replace(/'/g, "''")}'` : "",
      "$dialog.ShowNewFolderButton = $false",
      "$owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true }",
      "$result = $dialog.ShowDialog($owner)",
      "$owner.Dispose()",
      "if ($result -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $dialog.SelectedPath }",
    ]
      .filter(Boolean)
      .join("; ");
    const { stdout } = await runExec("powershell.exe", ["-NoProfile", "-STA", "-Command", script], {
      timeout: 120000,
    });
    const picked = normalizePickedPath(stdout);
    return picked ? { path: picked, cancelled: false } : { path: null, cancelled: true };
  }

  if (platform === "darwin") {
    const script = [
      "on run argv",
      '  set promptText to "Select your repositories folder"',
      '  if (count of argv) > 0 and item 1 of argv is not "" then',
      "    try",
      "      set defaultLoc to POSIX file (item 1 of argv) as alias",
      "      return POSIX path of (choose folder with prompt promptText default location defaultLoc)",
      "    end try",
      "  end if",
      "  return POSIX path of (choose folder with prompt promptText)",
      "end run",
    ].join("\n");
    const args = ["-e", script, "--", startDir || ""];
    try {
      const { stdout } = await runExec("osascript", args, { timeout: 120000 });
      const picked = normalizePickedPath(stdout);
      return picked ? { path: picked, cancelled: false } : { path: null, cancelled: true };
    } catch (error) {
      const detail = `${error?.stderr || ""} ${error?.message || ""}`;
      if (/User canceled|-128/i.test(detail)) {
        return { path: null, cancelled: true };
      }
      if (error?.code === "ENOENT") {
        return {
          path: null,
          cancelled: false,
          unsupported: true,
          message: "Native folder picker is unavailable here. Type or paste a folder path directly.",
        };
      }
      throw error;
    }
  }

  if (platform === "linux") {
    if (!env.DISPLAY && !env.WAYLAND_DISPLAY) {
      return {
        path: null,
        cancelled: false,
        unsupported: true,
        message: "No desktop display detected. Type or paste a folder path directly.",
      };
    }

    const candidates = [
      {
        cmd: "zenity",
        args: [
          "--file-selection",
          "--directory",
          "--title=Select your repositories folder",
          ...(startDir ? [`--filename=${startDir.endsWith("/") ? startDir : `${startDir}/`}`] : []),
        ],
      },
      {
        cmd: "kdialog",
        args: ["--getexistingdirectory", startDir || env.HOME || ".", "--title", "Select your repositories folder"],
      },
    ];

    for (const candidate of candidates) {
      try {
        const { stdout } = await runExec(candidate.cmd, candidate.args, { timeout: 120000 });
        const picked = normalizePickedPath(stdout);
        return picked ? { path: picked, cancelled: false } : { path: null, cancelled: true };
      } catch (error) {
        if (error?.code === "ENOENT") continue;
        // zenity and kdialog exit with code 1 when the user cancels
        if (error?.code === 1) {
          return { path: null, cancelled: true };
        }
        throw error;
      }
    }

    return {
      path: null,
      cancelled: false,
      unsupported: true,
      message: "Install zenity or kdialog for native folder browsing, or type/paste a folder path directly.",
    };
  }

  return {
    path: null,
    cancelled: false,
    unsupported: true,
    message: "Native folder picker is not supported on this OS. Type or paste a folder path directly.",
  };
}
