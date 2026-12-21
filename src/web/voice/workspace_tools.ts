// Fast, read-only, cwd-confined workspace inspection tools for Live voice.
// Runs asynchronously with strict realpath confinement and secret-file refusal
// so voice can inspect READMEs, file trees, and code in ~20-50 ms without
// spinning up a full background coding turn.

import { lstat, open, readdir, realpath } from "node:fs/promises";
import { basename, relative, resolve } from "node:path";

const MAX_READ_FILE_BYTES = 2 * 1024 * 1024;
const MAX_READ_CHARS = 6_000;
const DEFAULT_READ_LINES = 120;
const MAX_READ_LINES = 300;
const DEFAULT_LIST_LIMIT = 60;
const MAX_LIST_LIMIT = 150;
const DEFAULT_GREP_LIMIT = 25;
const MAX_GREP_LIMIT = 50;
const MAX_GREP_CHARS = 5_000;
const GREP_TIMEOUT_MS = 3_000;

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "__pycache__",
  ".venv",
  "venv",
  "dist",
  "target",
  ".next",
  ".cache",
]);

const SECRET_NAME_RE =
  /^(?:\.env(?:\..+)?|auth\.json|mcp-auth\.json|credentials\.json|\.netrc|\.npmrc|\.pypirc|id_rsa(?:\.pub)?|id_ed25519(?:\.pub)?|.*\.(?:pem|key|p12|pfx))$/i;

function isSecretPath(relPath: string): boolean {
  const parts = relPath.split("/").filter(Boolean);
  for (const part of parts) {
    if (part === ".git" || SECRET_NAME_RE.test(part)) return true;
  }
  return false;
}

async function resolveConfined(
  cwd: string,
  subpath?: string,
): Promise<{ root: string; full: string; rel: string }> {
  const root = await realpath(cwd);
  const cleaned = typeof subpath === "string" ? subpath.trim() : "";
  const candidate = cleaned ? resolve(root, cleaned) : root;
  const relCandidate = relative(root, candidate);
  if (
    relCandidate.startsWith("..") ||
    relCandidate === ".." ||
    resolve(root, relCandidate) !== candidate
  ) {
    throw new Error("Path escapes workspace root.");
  }
  const full = await realpath(candidate);
  const rel = relative(root, full).replaceAll("\\", "/");
  if (rel.startsWith("..") || rel === "..") {
    throw new Error("Symlink escapes workspace root.");
  }
  if (rel && isSecretPath(rel)) {
    throw new Error("Refused to access credential or hidden git path.");
  }
  return { root, full, rel };
}

export async function voiceListFiles(
  cwd: string,
  subpath?: string,
  limitRaw?: unknown,
): Promise<{
  path: string;
  entries: Array<{ name: string; type: "dir" | "file" }>;
  truncated: boolean;
}> {
  const limit = Math.max(
    1,
    Math.min(MAX_LIST_LIMIT, Number(limitRaw) || DEFAULT_LIST_LIMIT),
  );
  const { full, rel } = await resolveConfined(cwd, subpath);
  const dirents = await readdir(full, { withFileTypes: true });
  const dirs: Array<{ name: string; type: "dir" | "file" }> = [];
  const files: Array<{ name: string; type: "dir" | "file" }> = [];

  for (const d of dirents) {
    const name = d.name;
    if (IGNORED_DIRS.has(name)) continue;
    const childRel = rel ? `${rel}/${name}` : name;
    if (isSecretPath(childRel)) continue;
    if (d.isDirectory()) {
      dirs.push({ name: `${name}/`, type: "dir" });
    } else if (d.isFile()) {
      files.push({ name, type: "file" });
    }
  }

  dirs.sort((a, b) => a.name.localeCompare(b.name));
  files.sort((a, b) => a.name.localeCompare(b.name));
  const combined = [...dirs, ...files];
  const truncated = combined.length > limit;
  return {
    path: rel || ".",
    entries: combined.slice(0, limit),
    truncated,
  };
}

export async function voiceReadFile(
  cwd: string,
  subpath: string,
  offsetRaw?: unknown,
  limitRaw?: unknown,
): Promise<{
  path: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  truncated: boolean;
  content: string;
}> {
  if (!subpath || !subpath.trim()) {
    throw new Error("path is required.");
  }
  const startLine = Math.max(1, Math.trunc(Number(offsetRaw) || 1));
  const lineLimit = Math.max(
    1,
    Math.min(
      MAX_READ_LINES,
      Math.trunc(Number(limitRaw) || DEFAULT_READ_LINES),
    ),
  );
  const { full, rel } = await resolveConfined(cwd, subpath);
  const st = await lstat(full);
  if (!st.isFile()) throw new Error("Path is not a regular file.");
  if (st.size > MAX_READ_FILE_BYTES) {
    throw new Error(
      `File is too large for quick read (${Math.round(st.size / 1024)} KB).`,
    );
  }
  const fh = await open(full, "r");
  let buf: Uint8Array;
  try {
    buf = new Uint8Array(st.size);
    let pos = 0;
    while (pos < st.size) {
      const { bytesRead } = await fh.read(buf, pos, st.size - pos, pos);
      if (bytesRead <= 0) break;
      pos += bytesRead;
    }
    buf = buf.subarray(0, pos);
  } finally {
    await fh.close().catch(() => {});
  }

  // Reject likely binary files (NUL byte in first 8 KB).
  const probeLen = Math.min(buf.length, 8192);
  for (let i = 0; i < probeLen; i++) {
    if (buf[i] === 0) throw new Error("Binary file cannot be read as text.");
  }

  const text = new TextDecoder("utf-8", { fatal: false }).decode(buf);
  const lines = text.split(/\r?\n/);
  const totalLines = lines.length;
  const slice = lines.slice(startLine - 1, startLine - 1 + lineLimit);
  let content = slice.join("\n");
  let truncated = startLine - 1 + slice.length < totalLines;
  if (content.length > MAX_READ_CHARS) {
    content = `${content.slice(0, MAX_READ_CHARS - 1)}…`;
    truncated = true;
  }
  return {
    path: rel || basename(full),
    startLine,
    endLine: startLine - 1 + slice.length,
    totalLines,
    truncated,
    content,
  };
}

export async function voiceGrepFiles(
  cwd: string,
  pattern: string,
  subpath?: string,
  limitRaw?: unknown,
): Promise<{
  path: string;
  matches: string[];
  truncated: boolean;
}> {
  const cleanPattern = typeof pattern === "string" ? pattern.trim() : "";
  if (!cleanPattern) throw new Error("pattern is required.");
  const limit = Math.max(
    1,
    Math.min(
      MAX_GREP_LIMIT,
      Math.trunc(Number(limitRaw) || DEFAULT_GREP_LIMIT),
    ),
  );
  const { root, full, rel } = await resolveConfined(cwd, subpath);
  const rgBin = Bun.which("rg");
  if (!rgBin) throw new Error("rg is unavailable on this host.");

  const args = [
    rgBin,
    "--no-heading",
    "--line-number",
    "--color",
    "never",
    "--smart-case",
    "--max-count",
    "5",
    "--max-filesize",
    "512K",
    "--glob",
    "!.git/**",
    "--glob",
    "!node_modules/**",
    "--glob",
    "!__pycache__/**",
    "--glob",
    "!.venv/**",
    "--glob",
    "!dist/**",
    "--glob",
    "!target/**",
    "--glob",
    "!.env*",
    "--glob",
    "!*auth*.json",
    "--glob",
    "!*.pem",
    "--glob",
    "!*.key",
    "--",
    cleanPattern,
    full,
  ];

  const proc = Bun.spawn(args, {
    cwd: root,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  const timer = setTimeout(() => {
    try {
      proc.kill("SIGKILL");
    } catch {}
  }, GREP_TIMEOUT_MS);

  let stdout = "";
  try {
    stdout = await new Response(proc.stdout).text();
    await proc.exited.catch(() => {});
  } finally {
    clearTimeout(timer);
  }

  const rawLines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const matches: string[] = [];
  let totalChars = 0;
  let truncated = false;
  const prefix = `${root}/`;
  for (const line of rawLines) {
    const cleaned = line.startsWith(prefix) ? line.slice(prefix.length) : line;
    const colon = cleaned.indexOf(":");
    const filePart = colon > 0 ? cleaned.slice(0, colon) : cleaned;
    if (isSecretPath(filePart)) continue;
    const clipped =
      cleaned.length > 240 ? `${cleaned.slice(0, 239)}…` : cleaned;
    if (
      matches.length >= limit ||
      totalChars + clipped.length > MAX_GREP_CHARS
    ) {
      truncated = true;
      break;
    }
    matches.push(clipped);
    totalChars += clipped.length + 1;
  }

  return {
    path: rel || ".",
    matches,
    truncated,
  };
}
