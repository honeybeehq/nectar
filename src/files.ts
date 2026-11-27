import path from "node:path";
import os from "node:os";
import { access, lstat, mkdir, readdir, rename, rm } from "node:fs/promises";
import { runCommand } from "./commands.js";

async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

function insideRoot(targets: string[], allowedRoot: string, verb: string): string[] {
  const root = path.resolve(allowedRoot);
  const safe = targets.map((target) => path.resolve(target)).filter((target) => target.startsWith(`${root}${path.sep}`));
  if (safe.length !== targets.length || safe.some((target) => target === root || target === os.homedir() || target === "/")) {
    throw new Error(`Refusing to ${verb} a path outside the Nectar state root`);
  }
  return safe;
}

export async function diskBytes(target: string): Promise<number> {
  const info = await lstat(target).catch(() => undefined);
  if (info === undefined) return 0;
  const own = info.blocks > 0 ? info.blocks * 512 : info.size;
  if (!info.isDirectory()) return own;
  const entries = await readdir(target).catch(() => []);
  let total = own;
  for (const entry of entries) total += await diskBytes(path.join(target, entry));
  return total;
}

export async function deletePaths(targets: string[], allowedRoot: string): Promise<void> {
  for (const target of insideRoot(targets, allowedRoot, "delete")) await rm(target, { recursive: true, force: true });
}

export async function trashPaths(targets: string[], allowedRoot: string): Promise<void> {
  const root = path.resolve(allowedRoot);
  const safe = insideRoot(targets, allowedRoot, "trash");
  const present: string[] = [];
  for (const target of safe) if (await exists(target)) present.push(target);
  if (present.length === 0) return;

  const trashBin = process.env.NECTAR_TRASH_BIN ?? (process.platform === "darwin" ? "/usr/bin/trash" : "gio");
  const args = process.platform === "darwin" || process.env.NECTAR_TRASH_BIN !== undefined ? present : ["trash", ...present];
  try {
    const result = await runCommand(trashBin, args);
    if (result.exitCode === 0) return;
  } catch {
    // Fall through to a recoverable state-local trash directory.
  }
  const fallback = path.join(root, ".trash");
  await mkdir(fallback, { recursive: true });
  for (const target of present) {
    await rename(target, path.join(fallback, `${path.basename(target)}-${Date.now()}-${Math.random().toString(16).slice(2)}`));
  }
}
