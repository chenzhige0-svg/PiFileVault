import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { open, stat } from "node:fs/promises";
import path from "node:path";

import type { ExtractionConfig, FileProfile } from "@pifv/shared";
import { FileProfileSchema } from "@pifv/shared";

import { isTextLike, mimeFromFileName } from "./mime.js";
import { sniffFileContent } from "./sniff.js";

export class ExtractorError extends Error {
  readonly code: "SPAWN" | "TIMEOUT" | "EXIT" | "PARSE";

  constructor(code: ExtractorError["code"], message: string) {
    super(message);
    this.name = "ExtractorError";
    this.code = code;
  }
}

interface CommandResult {
  stdout: string;
  stderr: string;
  code: number;
}

function killTree(pid: number | undefined): void {
  if (!pid) return;
  if (process.platform === "win32") {
    const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true });
    killer.on("error", () => undefined);
    return;
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // already gone
  }
}

async function runCommand(command: string, args: string[], timeoutMs: number): Promise<CommandResult> {
  return new Promise<CommandResult>((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, {
        windowsHide: true,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      reject(new ExtractorError("SPAWN", `Could not start ${command}: ${String(error)}`));
      return;
    }

    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      killTree(child.pid);
      reject(new ExtractorError("TIMEOUT", `${command} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < 20_000_000) stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 2_000_000) stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new ExtractorError("SPAWN", `Could not run ${command}: ${error.message}`));
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        reject(
          new ExtractorError(
            "EXIT",
            `${command} exited with code ${String(code)}: ${stderr.trim().split(/\r?\n/).slice(-3).join(" | ")}`,
          ),
        );
        return;
      }
      resolve({ stdout, stderr, code: code ?? 0 });
    });
  });
}

function parseProfileOutput(stdout: string): FileProfile {
  const trimmed = stdout.trim();
  const candidates = [trimmed, ...trimmed.split(/\r?\n/).reverse()];
  let lastError: unknown;
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      return FileProfileSchema.parse(JSON.parse(candidate));
    } catch (error) {
      lastError = error;
    }
  }
  throw new ExtractorError("PARSE", `Extractor returned invalid FileProfile JSON: ${String(lastError)}`);
}

export class ExtractorClient {
  private readonly config: ExtractionConfig;

  constructor(config: ExtractionConfig) {
    this.config = config;
  }

  /**
   * Python sidecar first, TypeScript fallback second. A missing uv, a timeout,
   * a nonzero exit or malformed JSON all degrade instead of failing the file
   * processing run.
   *
   * `knownSha256` is the hash the caller already computed for this exact file.
   * Passing it avoids a second full read in the sidecar/fallback; the executor
   * re-verifies the bytes against it during the move.
   */
  async extract(filePath: string, knownSha256?: string): Promise<FileProfile> {
    const resolved = path.resolve(filePath);
    let sidecarError: unknown;

    if (this.config.enabled) {
      try {
        return await this.extractWithPython(resolved, knownSha256);
      } catch (error) {
        sidecarError = error;
      }
    }

    return this.extractWithTypeScript(resolved, sidecarError, knownSha256);
  }

  private async extractWithPython(filePath: string, knownSha256?: string): Promise<FileProfile> {
    const projectDir = this.config.projectDir;
    const pyproject = path.join(projectDir, "pyproject.toml");
    if (!existsSync(pyproject)) {
      throw new ExtractorError("SPAWN", `Python project not found at ${pyproject}`);
    }

    const hashArgs = knownSha256 ? ["--sha256", knownSha256] : [];
    let result: CommandResult;
    try {
      result = await runCommand(
        this.config.command,
        ["run", "--project", projectDir, "extractor", filePath, ...hashArgs],
        this.config.timeoutMs,
      );
    } catch (error) {
      if (error instanceof ExtractorError && error.code === "TIMEOUT") throw error;
      result = await this.runPythonDirectly(filePath, hashArgs);
    }

    const profile = parseProfileOutput(result.stdout);
    return {
      ...profile,
      path: filePath,
      ...(knownSha256 ? { sha256: knownSha256 } : {}),
      textPreview: profile.textPreview.slice(0, this.config.maxPreviewChars),
      metadata: { ...profile.metadata, extractor: "python-sidecar" },
    };
  }

  private async runPythonDirectly(filePath: string, hashArgs: string[] = []): Promise<CommandResult> {
    const cli = path.join(this.config.projectDir, "src", "extractor", "cli.py");
    if (!existsSync(cli)) {
      throw new ExtractorError("SPAWN", `Extractor CLI not found at ${cli}`);
    }
    return runCommand(this.config.pythonCommand, [cli, filePath, ...hashArgs], this.config.timeoutMs);
  }

  private async extractWithTypeScript(
    filePath: string,
    sidecarError: unknown,
    knownSha256?: string,
  ): Promise<FileProfile> {
    const reason = sidecarError instanceof Error ? sidecarError.message : sidecarError ? String(sidecarError) : "";
    const warnings = reason ? [`Python extractor unavailable: ${reason.slice(0, 500)}`] : [];

    let info;
    try {
      info = await stat(filePath);
    } catch (error) {
      throw new ExtractorError("EXIT", `Cannot read ${filePath}: ${String(error)}`);
    }
    if (!info.isFile()) {
      throw new ExtractorError("EXIT", `Only regular files are supported: ${filePath}`);
    }

    const { sha256File } = await import("@pifv/fs-guard");
    const sha256 = knownSha256 ?? (await sha256File(filePath));
    const ext = path.extname(filePath).toLowerCase();
    const mime = mimeFromFileName(filePath);
    const text = isTextLike(filePath, mime);
    let textPreview = "";
    if (text && this.config.maxPreviewChars > 0) {
      try {
        const handle = await open(filePath, "r");
        try {
          const buffer = Buffer.alloc(this.config.maxPreviewChars * 4);
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
          const slice = buffer.subarray(0, bytesRead);
          const decoded =
            slice.length >= 2 && slice[0] === 0xff && slice[1] === 0xfe
              ? slice.subarray(2).toString("utf16le")
              : slice.toString("utf8");
          textPreview = decoded.replace(/\0/g, "").slice(0, this.config.maxPreviewChars);
        } finally {
          await handle.close();
        }
      } catch (error) {
        warnings.push(`Preview read failed: ${String(error)}`);
      }
    }

    return FileProfileSchema.parse({
      path: filePath,
      name: path.basename(filePath),
      ext,
      mime,
      size: info.size,
      sha256,
      textPreview,
      metadata: {
        extractor: "typescript-fallback",
        mtimeMs: info.mtimeMs,
      },
      warnings,
    });
  }
}

/** Cheap profile for Tier 0/1. No sidecar, no preview, no model call. */
export async function buildBasicProfile(filePath: string): Promise<FileProfile> {
  const resolved = path.resolve(filePath);
  const info = await stat(resolved);
  if (!info.isFile()) {
    throw new ExtractorError("EXIT", `Only regular files are supported: ${filePath}`);
  }
  const { sha256File } = await import("@pifv/fs-guard");
  const [sha256, contentSniff] = await Promise.all([
    sha256File(resolved),
    sniffFileContent(resolved),
  ]);
  const warnings = contentSniff.mismatch
    ? [
        `Content does not match extension ${path.extname(resolved) || "(none)"}: bytes look like ${contentSniff.kind}.`,
      ]
    : [];
  return FileProfileSchema.parse({
    path: resolved,
    name: path.basename(resolved),
    ext: path.extname(resolved).toLowerCase(),
    mime: mimeFromFileName(resolved),
    size: info.size,
    sha256,
    textPreview: "",
    metadata: { extractor: "basic", mtimeMs: info.mtimeMs, contentSniff },
    warnings,
  });
}
