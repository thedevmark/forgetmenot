/**
 * Ollama process management — locate, probe, and (when needed) start the
 * local server so "Ollama isn't running" stops being a setup step.
 *
 * Design (stage 1 of managed local AI):
 *   - locate: OLLAMA_PATH env override → PATH lookup → default install
 *     dirs. Returns null when nothing is installed; callers keep their
 *     install guidance in that case.
 *   - ensureRunning: if the target URL already answers, nothing to do.
 *     Otherwise spawn `ollama serve` HIDDEN (no window, no tray app) and
 *     poll /v1/models until it answers or the patience budget runs out.
 *   - Only the default Ollama URL (127.0.0.1:11434) is auto-started —
 *     LM Studio / llama.cpp ports are other products and must never get
 *     an Ollama binary spawned at them.
 *
 * Teardown: the spawned child is tracked and killed on process exit, but
 * the real guarantee is the tray's Windows Job Object (KILL_ON_JOB_CLOSE
 * covers the whole runtime process tree) — the server can never outlive
 * ForgetMeNot even if our own cleanup never runs.
 */

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface OllamaLocator {
  path: string | null;
  source: "env" | "path" | "default-install" | null;
}

const DEFAULT_INSTALLS: string[] = process.platform === "win32"
  ? [join(process.env.LOCALAPPDATA ?? "", "Programs", "Ollama", "ollama.exe")]
  : ["/opt/homebrew/bin/ollama", "/usr/local/bin/ollama", "/usr/bin/ollama"];

/** Find an ollama binary without spawning anything long-lived. The PATH
 *  probe runs `ollama --version`, which doubles as a sanity check that
 *  the binary actually executes on this machine. */
export async function locateOllama(): Promise<OllamaLocator> {
  const envPath = process.env.OLLAMA_PATH;
  if (envPath && existsSync(envPath)) return { path: envPath, source: "env" };
  try {
    const { stdout } = await execFileAsync("ollama", ["--version"], {
      timeout: 10_000,
      windowsHide: true,
    });
    if (stdout.trim()) return { path: "ollama", source: "path" };
  } catch {
    // not on PATH — fall through to the default install locations
  }
  for (const p of DEFAULT_INSTALLS) {
    if (p && existsSync(p)) return { path: p, source: "default-install" };
  }
  return { path: null, source: null };
}

/** True when baseUrl is the Ollama default localhost endpoint — the only
 *  URL auto-start is allowed to target. */
export function isDefaultOllamaUrl(baseUrl: string): boolean {
  try {
    const u = new URL(baseUrl);
    return (u.hostname === "127.0.0.1" || u.hostname === "localhost") && u.port === "11434";
  } catch {
    return false;
  }
}

/** Accepts a bare root (http://127.0.0.1:11434) OR an already /v1-
 *  normalized URL — a trailing /v1 is stripped before probing so both
 *  spellings hit /v1/models exactly once. */
function ollamaRoot(baseUrl: string): string {
  return baseUrl.replace(/\/v1\/?$/, "");
}

export async function isOllamaUp(baseUrl: string): Promise<boolean> {
  try {
    const res = await fetch(`${ollamaRoot(baseUrl)}/v1/models`, { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
}

export interface EnsureResult {
  ok: boolean;
  /** True when WE spawned the server this call (vs. it already running). */
  started: boolean;
  /** "not-installed" | "start-timeout" | "spawn-failed" on failure. */
  detail?: string;
}

export interface EnsureDeps {
  locate?: () => Promise<OllamaLocator>;
  spawnFn?: (path: string) => ChildProcess;
  /** Patience budget for the first /v1/models answer after spawning. */
  waitMs?: number;
}

let managedChild: ChildProcess | null = null;

/** Ensure an Ollama server answers at baseUrl, starting one if needed.
 *  Never throws — callers branch on the result. */
export async function ensureOllamaRunning(
  baseUrl: string,
  deps: EnsureDeps = {},
): Promise<EnsureResult> {
  if (await isOllamaUp(baseUrl)) return { ok: true, started: false };

  const locate = deps.locate ?? locateOllama;
  const spawnFn = deps.spawnFn ?? ((p: string) =>
    spawn(p, ["serve"], {
      stdio: "ignore",
      windowsHide: true,
      // Explicit 127.0.0.1 bind — some installs inherit LAN-visible
      // settings from the tray app's config; ours is loopback only.
      env: { ...process.env, OLLAMA_HOST: "127.0.0.1:11434" },
    }));

  const loc = await locate();
  if (!loc.path) return { ok: false, started: false, detail: "not-installed" };

  try {
    managedChild = spawnFn(loc.path);
  } catch {
    return { ok: false, started: false, detail: "spawn-failed" };
  }
  managedChild.on("exit", () => { if (managedChild !== null) managedChild = null; });

  const deadline = Date.now() + (deps.waitMs ?? 20_000);
  while (Date.now() < deadline) {
    if (await isOllamaUp(baseUrl)) return { ok: true, started: true };
    await new Promise((r) => setTimeout(r, 400));
  }
  return { ok: false, started: true, detail: "start-timeout" };
}

/** Kill a server WE spawned (no-op when the user's own Ollama is in use).
 *  Registered from index.ts on process exit; the job object is the real
 *  backstop if this never fires. */
export function stopManagedOllama(): void {
  if (managedChild) {
    managedChild.kill();
    managedChild = null;
  }
}
