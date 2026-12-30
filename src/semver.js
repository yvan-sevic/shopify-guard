export function parseVersion(input) {
  if (!input || typeof input !== "string") return null;
  const cleaned = input.trim().replace(/^[^\d]*/, "");
  const match = cleaned.match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    raw: `${match[1]}.${match[2]}.${match[3]}`,
  };
}

export function compareVersions(a, b) {
  const left = typeof a === "string" ? parseVersion(a) : a;
  const right = typeof b === "string" ? parseVersion(b) : b;
  if (!left || !right) return 0;
  if (left.major !== right.major) return left.major - right.major;
  if (left.minor !== right.minor) return left.minor - right.minor;
  return left.patch - right.patch;
}

function satisfiesComparator(version, comparator) {
  const trimmed = comparator.trim();
  if (!trimmed || trimmed === "*") return true;
  const match = trimmed.match(/^(<=|>=|<|>|=)?\s*(.+)$/);
  if (!match) return false;
  const op = match[1] || "=";
  const target = parseVersion(match[2]);
  const current = parseVersion(version);
  if (!target || !current) return false;
  const cmp = compareVersions(current, target);
  if (op === "<") return cmp < 0;
  if (op === "<=") return cmp <= 0;
  if (op === ">") return cmp > 0;
  if (op === ">=") return cmp >= 0;
  return cmp === 0;
}

export function satisfiesRange(version, range) {
  if (!version || !range) return false;
  const tokens = range
    .replace(/,/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const comparators = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (/^(<=|>=|<|>|=)$/.test(token)) {
      comparators.push(`${token} ${tokens[i + 1] || ""}`);
      i += 1;
    } else {
      comparators.push(token);
    }
  }
  return comparators.length > 0 && comparators.every((part) => satisfiesComparator(version, part));
}

export function isBehind(installed, patched) {
  if (!installed || !patched) return false;
  return compareVersions(installed, patched) < 0;
}
