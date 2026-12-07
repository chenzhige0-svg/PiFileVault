import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_HELPER = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  process.env.PIFV_WIN_HELPER ?? "../../../scripts/win-fs-helper.ps1",
);

export interface WindowsHelperResult {
  ok: boolean;
  data?: Record<string, unknown>;
  error?: string;
}

function powershell(): string {
  return process.env.PIFV_POWERSHELL ?? "powershell.exe";
}

async function invokeHelper(command: string, filePath: string): Promise<WindowsHelperResult> {
  if (process.platform !== "win32") {
    return { ok: false, error: "Windows helper is only available on win32" };
  }
  if (!existsSync(DEFAULT_HELPER)) {
    return { ok: false, error: `Helper script not found: ${DEFAULT_HELPER}` };
  }
  if (!path.isAbsolute(filePath)) {
    return { ok: false, error: "Helper path must be absolute" };
  }

  return new Promise((resolve) => {
    const child = spawn(
      powershell(),
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", DEFAULT_HELPER, command, "-Path", filePath],
      { windowsHide: true },
    );
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      resolve({ ok: false, error: "Windows helper timed out" });
    }, 15_000);

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ ok: false, error: error.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        resolve({ ok: false, error: stderr.trim() || `Helper exited with code ${code}` });
        return;
      }
      try {
        const parsed = JSON.parse(stdout.trim()) as Record<string, unknown>;
        resolve({ ok: true, data: parsed });
      } catch {
        resolve({ ok: false, error: `Invalid helper JSON: ${stdout.trim()}` });
      }
    });
  });
}

/** Best-effort Windows sharing-violation check. Returns null when unknown. */
export async function testFileLocked(filePath: string): Promise<boolean | null> {
  const result = await invokeHelper("Test-FileLock", filePath);
  if (!result.ok || typeof result.data?.locked !== "boolean") return null;
  return result.data.locked;
}

/**
 * Explicitly moves a file to the Windows Recycle Bin. The agent's own deletion
 * path uses the sandbox `_Trash` directory; this helper exists for user-invoked
 * maintenance scripts, never for automatic pipeline cleanup.
 */
export async function moveToSystemRecycleBin(filePath: string): Promise<boolean> {
  const result = await invokeHelper("Move-ToRecycleBin", filePath);
  return result.ok;
}
