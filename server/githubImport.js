/**
 * githubImport – Safe GitHub repository import via ZIP archive download.
 *
 * Replaces per-file blob API requests with a single repository zipball download,
 * streaming size checks, safe ZIP extraction (Zip Slip / symlink / ZIP bomb guards),
 * deterministic filtering, binary detection, and detailed import summaries.
 */
const zlib = require("zlib");
const yauzl = require("yauzl");

const DEFAULT_MAX_ARCHIVE_BYTES = 50 * 1024 * 1024; // 50 MB compressed archive limit
const DEFAULT_MAX_TOTAL_UNCOMPRESSED_BYTES = 25 * 1024 * 1024; // 25 MB extracted text limit
const DEFAULT_MAX_FILE_BYTES = 250 * 1024; // 250 KB per file
const DEFAULT_MAX_IMPORTED_FILES = 300; // Up to 300 editable source files
const DEFAULT_MAX_ZIP_ENTRIES = 10000; // Central directory entry cap
const DEFAULT_TIMEOUT_MS = 45000; // 45s download timeout

const IGNORED_PREFIXES = [
  "node_modules/",
  ".git/",
  ".vscode/",
  ".idea/",
  "dist/",
  "build/",
  ".next/",
  "vendor/",
];

const IGNORED_EXTS = new Set([
  "png", "jpg", "jpeg", "gif", "webp", "ico", "svg", "pdf", "zip", "tar", "gz",
  "exe", "dll", "so", "dylib", "mp3", "mp4", "wav", "woff", "woff2", "ttf", "eot",
  "lock", "bin", "pyc", "class", "jar",
]);

class GitHubImportError extends Error {
  constructor(message, status = 500, details = null) {
    super(message);
    this.name = "GitHubImportError";
    this.status = status;
    this.details = details;
  }
}

/**
 * Parse a GitHub repo URL or shorthand into { owner, repo, branch }.
 */
function parseGitHubUrl(input) {
  if (!input || typeof input !== "string") return null;
  const trimmed = input
    .trim()
    .split(/[?#]/)[0]
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "");

  // Format: https://github.com/owner/repo/tree/branch
  const treeMatch = trimmed.match(/github\.com\/([^/]+)\/([^/]+)\/tree\/(.+)/i);
  if (treeMatch) {
    return { owner: treeMatch[1], repo: treeMatch[2], branch: treeMatch[3] };
  }

  // Format: https://github.com/owner/repo
  const urlMatch = trimmed.match(/github\.com\/([^/]+)\/([^/]+)/i);
  if (urlMatch) {
    return { owner: urlMatch[1], repo: urlMatch[2], branch: null };
  }

  // Format: owner/repo
  const slashMatch = trimmed.match(/^([^/\s]+)\/([^/\s]+)$/);
  if (slashMatch) {
    return { owner: slashMatch[1], repo: slashMatch[2], branch: null };
  }

  return null;
}

/**
 * Build standard GitHub API headers with optional Personal Access Token.
 */
function buildGitHubHeaders(token) {
  const headers = {
    "User-Agent": "PairEditor-App",
    "Accept": "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (token && String(token).trim()) {
    headers["Authorization"] = `Bearer ${String(token).trim()}`;
  }
  return headers;
}

/**
 * Format an informative error message from a failed GitHub API response.
 */
async function buildGitHubHttpError(res, { owner, repo, branch, hasToken, context }) {
  const errData = await res.json().catch(() => ({}));
  const ghMessage = errData?.message || "";
  const rateRemaining = res.headers.get("x-ratelimit-remaining");
  const rateReset = res.headers.get("x-ratelimit-reset");

  let resetHint = "";
  if (rateReset) {
    const resetSec = Number(rateReset);
    if (Number.isFinite(resetSec) && resetSec > 0) {
      const minutesLeft = Math.max(1, Math.ceil((resetSec * 1000 - Date.now()) / 60000));
      resetHint = ` Rate limit resets in ~${minutesLeft} min.`;
    }
  }

  if (res.status === 401) {
    return new GitHubImportError(
      "GitHub authentication failed. Please check that your Personal Access Token is valid and not expired.",
      401
    );
  }

  if (res.status === 403 || res.status === 429) {
    if (rateRemaining === "0" || /rate limit/i.test(ghMessage)) {
      const patHint = hasToken
        ? "Your token's GitHub API rate limit is temporarily exhausted."
        : "Provide a GitHub Personal Access Token to increase your limit from 60 to 5,000 requests/hour.";
      return new GitHubImportError(
        `GitHub API rate limit exceeded.${resetHint} ${patHint}`.trim(),
        res.status
      );
    }
    return new GitHubImportError(
      ghMessage ||
        `Access denied for '${owner}/${repo}'. If this is a private repository, provide a Personal Access Token with 'repo' (or 'Contents: Read') permission.`,
      res.status
    );
  }

  if (res.status === 404) {
    if (context === "zipball" && branch) {
      return new GitHubImportError(
        `Branch '${branch}' or repository '${owner}/${repo}' was not found. If the repository is private, provide a valid Personal Access Token.`,
        404
      );
    }
    return new GitHubImportError(
      `Repository '${owner}/${repo}' not found. If it is private, please provide a GitHub Personal Access Token.`,
      404
    );
  }

  if (res.status === 409) {
    return new GitHubImportError(
      `Repository '${owner}/${repo}' appears to be empty.`,
      400
    );
  }

  return new GitHubImportError(
    ghMessage || `GitHub API returned HTTP ${res.status} while ${context === "repo" ? "fetching repository info" : "downloading repository archive"}.`,
    res.status >= 400 && res.status < 600 ? res.status : 502
  );
}

/**
 * Heuristic check to detect binary content that lacks an ignored binary extension.
 */
function isLikelyBinaryBuffer(buf) {
  if (!buf || buf.length === 0) return false;
  const sampleLen = Math.min(buf.length, 8192);
  let suspiciousControl = 0;

  for (let i = 0; i < sampleLen; i++) {
    const byte = buf[i];
    if (byte === 0) return true; // Null byte strongly indicates binary
    // Control chars other than tab (9), LF (10), VT (11), FF (12), CR (13), ESC (27)
    if ((byte < 9) || (byte > 13 && byte < 27) || (byte > 27 && byte < 32)) {
      suspiciousControl++;
    }
  }

  return suspiciousControl / sampleLen > 0.1;
}

/**
 * Validate raw ZIP path against Zip Slip traversal and normalize slashes.
 * Returns normalized path or null if unsafe.
 */
function normalizeSafeZipPath(rawPath) {
  if (typeof rawPath !== "string" || rawPath.length === 0) return null;
  if (rawPath.includes("\0")) return null;

  const forward = rawPath.replace(/\\/g, "/");
  // Reject absolute paths or Windows drive prefixes
  if (forward.startsWith("/") || /^[a-zA-Z]:/.test(forward)) return null;

  const segments = forward.split("/");
  for (const seg of segments) {
    if (seg === "..") return null;
  }
  return forward;
}

/**
 * Check if an entry path should be filtered out by directory prefix or extension.
 */
function shouldIgnoreFilePath(relPath) {
  if (IGNORED_PREFIXES.some((prefix) => relPath.startsWith(prefix) || relPath.includes("/" + prefix))) {
    return true;
  }
  const baseName = relPath.split("/").pop() || "";
  const ext = baseName.includes(".") ? baseName.split(".").pop().toLowerCase() : "";
  return Boolean(ext && IGNORED_EXTS.has(ext));
}

/**
 * Read a yauzl entry stream with strict per-entry and total-uncompressed size limits.
 */
function readEntryStreamSafely(zipfile, entry, maxFileBytes, remainingTotalBytes) {
  return new Promise((resolve) => {
    zipfile.openReadStream(entry, (openErr, readStream) => {
      if (openErr || !readStream) {
        return resolve({
          status: "failed",
          reason: openErr?.message || "Unable to open ZIP entry stream.",
        });
      }

      const chunks = [];
      let entryBytes = 0;
      let settled = false;

      const finish = (result) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };

      readStream.on("data", (chunk) => {
        if (settled) return;
        entryBytes += chunk.length;

        if (entryBytes > maxFileBytes) {
          readStream.destroy();
          return finish({ status: "tooLarge", bytes: entryBytes });
        }
        if (entryBytes > remainingTotalBytes) {
          readStream.destroy();
          return finish({ status: "totalLimitExceeded", bytes: entryBytes });
        }

        chunks.push(chunk);
      });

      readStream.on("error", (streamErr) => {
        finish({
          status: "failed",
          reason: streamErr?.message || "ZIP decompression failed.",
        });
      });

      readStream.on("end", () => {
        finish({
          status: "ok",
          buffer: Buffer.concat(chunks, entryBytes),
          bytes: entryBytes,
        });
      });
    });
  });
}

/**
 * Open a ZIP buffer with yauzl and read all Central Directory entries safely.
 */
function openZipBuffer(zipBuffer) {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(
      zipBuffer,
      { lazyEntries: true, validateEntrySizes: true, decodeStrings: true },
      (err, zipfile) => {
        if (err || !zipfile) {
          return reject(
            new GitHubImportError(
              `Downloaded repository archive is invalid or corrupted: ${err?.message || "Unreadable ZIP"}`,
              502
            )
          );
        }
        resolve(zipfile);
      }
    );
  });
}

/**
 * Read all Central Directory entry headers first (without decompressing) so we can
 * accurately detect GitHub's single top-level root folder before extracting files.
 */
function collectZipEntries(zipfile, maxZipEntries) {
  return new Promise((resolve, reject) => {
    const entries = [];
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      try {
        zipfile.close();
      } catch {}
      reject(err);
    };

    zipfile.on("error", (err) => {
      fail(new GitHubImportError(`Corrupted ZIP archive: ${err.message}`, 502));
    });

    zipfile.on("entry", (entry) => {
      if (settled) return;
      if (entries.length >= maxZipEntries) {
        return fail(
          new GitHubImportError(
            `Repository archive exceeds the maximum supported entry count (${maxZipEntries}).`,
            413
          )
        );
      }
      entries.push(entry);
      zipfile.readEntry();
    });

    zipfile.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(entries);
    });

    zipfile.readEntry();
  });
}

/**
 * Extract eligible text source files safely from a GitHub repository ZIP buffer.
 */
async function extractRepoFilesFromZipBuffer(zipBuffer, options = {}) {
  const {
    guessLanguageFromPath = () => "plaintext",
    maxFileBytes = DEFAULT_MAX_FILE_BYTES,
    maxImportedFiles = DEFAULT_MAX_IMPORTED_FILES,
    maxTotalUncompressedBytes = DEFAULT_MAX_TOTAL_UNCOMPRESSED_BYTES,
    maxZipEntries = DEFAULT_MAX_ZIP_ENTRIES,
  } = options;

  if (!Buffer.isBuffer(zipBuffer) || zipBuffer.length === 0) {
    throw new GitHubImportError("Downloaded repository archive is empty.", 502);
  }

  const zipfile = await openZipBuffer(zipBuffer);
  const entries = await collectZipEntries(zipfile, maxZipEntries);

  // Detect common top-level wrapper folder used by GitHub zipballs (e.g. "owner-repo-sha/")
  const nonEmptyPaths = entries
    .map((e) => (typeof e.fileName === "string" ? e.fileName.replace(/\\/g, "/") : ""))
    .filter(Boolean);

  let commonRootPrefix = "";
  if (nonEmptyPaths.length > 0 && nonEmptyPaths[0].includes("/")) {
    const firstRoot = nonEmptyPaths[0].split("/")[0] + "/";
    if (firstRoot !== "/" && nonEmptyPaths.every((p) => p.startsWith(firstRoot))) {
      commonRootPrefix = firstRoot;
    }
  }

  const importedFiles = [];
  const failedFiles = [];
  const skipped = {
    ignored: 0,
    tooLarge: 0,
    binary: 0,
    symlinks: 0,
    unsafePath: 0,
    limitReached: 0,
    total: 0,
  };

  let totalFileEntries = 0;
  let totalBytes = 0;

  try {
    for (const entry of entries) {
      const rawName = entry.fileName;

      // Skip directory entries
      if (typeof rawName === "string" && (rawName.endsWith("/") || rawName.endsWith("\\"))) {
        continue;
      }

      totalFileEntries++;

      const safeNormalized = normalizeSafeZipPath(rawName);
      if (!safeNormalized) {
        skipped.unsafePath++;
        continue;
      }

      let relPath = commonRootPrefix && safeNormalized.startsWith(commonRootPrefix)
        ? safeNormalized.slice(commonRootPrefix.length)
        : safeNormalized;

      relPath = relPath.replace(/^\.\//, "").replace(/^\/+/, "");
      if (!relPath || relPath.split("/").some((s) => s === "" || s === "." || s === "..")) {
        skipped.unsafePath++;
        continue;
      }

      // Skip UNIX symlinks (mode 0120000 in upper 16 bits of externalFileAttributes)
      const unixMode = (entry.externalFileAttributes >>> 16) & 0o170000;
      if (unixMode === 0o120000) {
        skipped.symlinks++;
        continue;
      }

      // Encrypted ZIP entries cannot be read without password and count as failed, not silently skipped
      if (typeof entry.isEncrypted === "function" && entry.isEncrypted()) {
        failedFiles.push({ path: relPath, reason: "Encrypted ZIP entry is not supported." });
        continue;
      }

      if (shouldIgnoreFilePath(relPath)) {
        skipped.ignored++;
        continue;
      }

      if (entry.uncompressedSize > maxFileBytes) {
        skipped.tooLarge++;
        continue;
      }

      if (importedFiles.length >= maxImportedFiles) {
        skipped.limitReached++;
        continue;
      }

      const remainingTotal = maxTotalUncompressedBytes - totalBytes;
      if (remainingTotal <= 0) {
        throw new GitHubImportError(
          `Extracted repository content exceeds the ${Math.round(maxTotalUncompressedBytes / (1024 * 1024))} MB safety limit.`,
          413
        );
      }

      const result = await readEntryStreamSafely(zipfile, entry, maxFileBytes, remainingTotal);

      if (result.status === "totalLimitExceeded") {
        throw new GitHubImportError(
          `Extracted repository content exceeds the ${Math.round(maxTotalUncompressedBytes / (1024 * 1024))} MB safety limit.`,
          413
        );
      }

      if (result.status === "tooLarge") {
        skipped.tooLarge++;
        continue;
      }

      if (result.status === "failed") {
        console.warn(`[github/import] Failed ZIP entry extraction for ${relPath}: ${result.reason}`);
        failedFiles.push({ path: relPath, reason: result.reason });
        continue;
      }

      if (typeof zlib.crc32 === "function") {
        const actualCrc = zlib.crc32(result.buffer) >>> 0;
        const expectedCrc = entry.crc32 >>> 0;
        if (actualCrc !== expectedCrc) {
          const reason = `CRC-32 checksum mismatch (expected 0x${expectedCrc.toString(16)}, got 0x${actualCrc.toString(16)}).`;
          console.warn(`[github/import] ${reason} File: ${relPath}`);
          failedFiles.push({ path: relPath, reason });
          continue;
        }
      }

      if (isLikelyBinaryBuffer(result.buffer)) {
        skipped.binary++;
        continue;
      }

      totalBytes += result.bytes;
      importedFiles.push({
        path: relPath,
        content: result.buffer.toString("utf8"),
        language: guessLanguageFromPath(relPath),
      });
    }
  } finally {
    try {
      zipfile.close();
    } catch {}
  }

  skipped.total =
    skipped.ignored +
    skipped.tooLarge +
    skipped.binary +
    skipped.symlinks +
    skipped.unsafePath +
    skipped.limitReached;

  const summary = {
    totalEntries: totalFileEntries,
    imported: importedFiles.length,
    skipped,
    failed: failedFiles.length,
    totalBytes,
    archiveBytes: zipBuffer.length,
    limits: {
      maxFiles: maxImportedFiles,
      maxFileBytes,
      maxTotalUncompressedBytes,
    },
  };

  return { files: importedFiles, failedFiles, summary };
}

/**
 * Resolve default branch for a public GitHub repository without hitting api.github.com
 * (avoids shared-IP 60 req/hr REST API rate limits on cloud hosts like Render).
 */
async function resolveDefaultBranchPublic(owner, repo, signal) {
  const infoRefsUrl = `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}.git/info/refs?service=git-upload-pack`;
  const res = await fetch(infoRefsUrl, {
    headers: { "User-Agent": "git/2.40.0" },
    redirect: "follow",
    signal,
  });

  if (res.status === 401 || res.status === 403 || res.status === 404) {
    throw new GitHubImportError(
      `Repository '${owner}/${repo}' not found. If it is private, please provide a GitHub Personal Access Token.`,
      404
    );
  }

  if (!res.ok) {
    throw new GitHubImportError(
      `Failed to inspect repository '${owner}/${repo}' (HTTP ${res.status}).`,
      res.status >= 400 && res.status < 600 ? res.status : 502
    );
  }

  const bodyText = await res.text();
  const symrefMatch = bodyText.match(/symref=HEAD:refs\/heads\/([^\s\0]+)/);
  if (symrefMatch && symrefMatch[1]) {
    return symrefMatch[1];
  }

  // Empty repositories have no HEAD symref
  if (!/refs\/heads\//.test(bodyText)) {
    throw new GitHubImportError(`Repository '${owner}/${repo}' appears to be empty.`, 400);
  }

  return "main";
}

/**
 * Download a public GitHub repository ZIP archive directly from codeload/github archive URLs
 * without consuming api.github.com REST API rate-limit quota.
 */
async function fetchPublicArchiveZip(owner, repo, branch, signal) {
  const encodedOwner = encodeURIComponent(owner);
  const encodedRepo = encodeURIComponent(repo);
  const encodedRef = branch.split("/").map(encodeURIComponent).join("/");

  const candidates = [
    `https://codeload.github.com/${encodedOwner}/${encodedRepo}/zip/refs/heads/${encodedRef}`,
    `https://github.com/${encodedOwner}/${encodedRepo}/archive/${encodedRef}.zip`,
  ];

  let lastRes = null;
  for (const url of candidates) {
    const res = await fetch(url, {
      headers: { "User-Agent": "PairEditor-App" },
      redirect: "follow",
      signal,
    });
    if (res.ok) return res;
    lastRes = res;
    await res.body?.cancel().catch(() => {});
    if (res.status !== 404) break;
  }

  if (lastRes && (lastRes.status === 404 || lastRes.status === 401 || lastRes.status === 403)) {
    throw new GitHubImportError(
      `Branch '${branch}' or repository '${owner}/${repo}' was not found. If the repository is private, provide a valid Personal Access Token.`,
      404
    );
  }

  throw new GitHubImportError(
    `Failed to download repository archive from GitHub (HTTP ${lastRes?.status || 502}).`,
    lastRes && lastRes.status >= 400 && lastRes.status < 600 ? lastRes.status : 502
  );
}

/**
 * Download a GitHub repository ZIP archive with size limits and timeout.
 */
async function downloadGitHubZipBuffer({
  owner,
  repo,
  branch,
  token,
  maxArchiveBytes = DEFAULT_MAX_ARCHIVE_BYTES,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  const hasToken = Boolean(token && String(token).trim());
  const headers = buildGitHubHeaders(token);
  let resolvedBranch = branch ? String(branch).trim() : null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("GitHub request timed out")), timeoutMs);

  try {
    let zipRes;

    if (hasToken) {
      // Authenticated flow via api.github.com (supports private repos + 5,000 req/hr per token)
      if (!resolvedBranch) {
        const repoUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
        const repoRes = await fetch(repoUrl, { headers, signal: controller.signal });
        if (!repoRes.ok) {
          throw await buildGitHubHttpError(repoRes, {
            owner,
            repo,
            branch: null,
            hasToken,
            context: "repo",
          });
        }
        const repoData = await repoRes.json();
        resolvedBranch = repoData.default_branch || "main";
      }

      const encodedRef = resolvedBranch.split("/").map(encodeURIComponent).join("/");
      const zipApiUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/zipball/${encodedRef}`;

      zipRes = await fetch(zipApiUrl, {
        headers,
        redirect: "follow",
        signal: controller.signal,
      });

      if (!zipRes.ok) {
        throw await buildGitHubHttpError(zipRes, {
          owner,
          repo,
          branch: resolvedBranch,
          hasToken,
          context: "zipball",
        });
      }
    } else {
      // Unauthenticated public repo flow: bypasses api.github.com's 60 req/hr shared-IP limit
      if (!resolvedBranch) {
        resolvedBranch = await resolveDefaultBranchPublic(owner, repo, controller.signal);
      }
      zipRes = await fetchPublicArchiveZip(owner, repo, resolvedBranch, controller.signal);
    }

    const contentLengthHeader = zipRes.headers.get("content-length");
    if (contentLengthHeader) {
      const declaredBytes = Number(contentLengthHeader);
      if (Number.isFinite(declaredBytes) && declaredBytes > maxArchiveBytes) {
        controller.abort();
        throw new GitHubImportError(
          `Repository archive is too large (${(declaredBytes / (1024 * 1024)).toFixed(1)} MB). Maximum supported archive size is ${Math.round(maxArchiveBytes / (1024 * 1024))} MB.`,
          413
        );
      }
    }

    if (!zipRes.body) {
      const arrBuf = await zipRes.arrayBuffer();
      const buf = Buffer.from(arrBuf);
      if (buf.length > maxArchiveBytes) {
        throw new GitHubImportError(
          `Repository archive exceeds the ${Math.round(maxArchiveBytes / (1024 * 1024))} MB limit.`,
          413
        );
      }
      return { zipBuffer: buf, branch: resolvedBranch };
    }

    const chunks = [];
    let downloadedBytes = 0;
    for await (const chunk of zipRes.body) {
      const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      downloadedBytes += bufChunk.length;
      if (downloadedBytes > maxArchiveBytes) {
        controller.abort();
        throw new GitHubImportError(
          `Repository archive exceeds the ${Math.round(maxArchiveBytes / (1024 * 1024))} MB size limit.`,
          413
        );
      }
      chunks.push(bufChunk);
    }

    return {
      zipBuffer: Buffer.concat(chunks, downloadedBytes),
      branch: resolvedBranch,
    };
  } catch (err) {
    if (err instanceof GitHubImportError) throw err;
    if (err?.name === "AbortError" || /timed out/i.test(err?.message || "")) {
      throw new GitHubImportError(
        `Timed out while downloading repository archive from GitHub after ${Math.round(timeoutMs / 1000)}s.`,
        504
      );
    }
    throw new GitHubImportError(
      err?.message || "Network error while downloading repository archive from GitHub.",
      502
    );
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Full pipeline: download GitHub repo zipball and safely extract eligible files.
 */
async function importGitHubRepoFromZip({
  owner,
  repo,
  branch,
  token,
  guessLanguageFromPath,
  maxArchiveBytes = DEFAULT_MAX_ARCHIVE_BYTES,
  maxTotalUncompressedBytes = DEFAULT_MAX_TOTAL_UNCOMPRESSED_BYTES,
  maxFileBytes = DEFAULT_MAX_FILE_BYTES,
  maxImportedFiles = DEFAULT_MAX_IMPORTED_FILES,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  const { zipBuffer, branch: resolvedBranch } = await downloadGitHubZipBuffer({
    owner,
    repo,
    branch,
    token,
    maxArchiveBytes,
    timeoutMs,
  });

  const extraction = await extractRepoFilesFromZipBuffer(zipBuffer, {
    guessLanguageFromPath,
    maxFileBytes,
    maxImportedFiles,
    maxTotalUncompressedBytes,
  });

  extraction.summary.limits.maxArchiveBytes = maxArchiveBytes;

  return {
    branch: resolvedBranch,
    ...extraction,
  };
}

module.exports = {
  GitHubImportError,
  parseGitHubUrl,
  isLikelyBinaryBuffer,
  normalizeSafeZipPath,
  shouldIgnoreFilePath,
  extractRepoFilesFromZipBuffer,
  downloadGitHubZipBuffer,
  importGitHubRepoFromZip,
  DEFAULT_MAX_ARCHIVE_BYTES,
  DEFAULT_MAX_TOTAL_UNCOMPRESSED_BYTES,
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_IMPORTED_FILES,
};
