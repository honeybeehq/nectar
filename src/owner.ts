import os from "node:os";
import { runCommand } from "./commands.js";
import type { EnvRecord } from "./types.js";

export type OwnerState = "active" | "inactive" | "unknown";

type HiveRows = Array<Record<string, unknown>> | undefined;

async function hiveRows(host: string | undefined): Promise<HiveRows> {
  const remote = host !== undefined && host.split(".")[0] !== os.hostname().split(".")[0];
  if (remote && !/^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(host)) return undefined;
  try {
    const result = await runCommand(remote ? "tailscale" : "hive", remote ? ["ssh", host, "hive", "list", "--all", "--json"] : ["list", "--all", "--json"], { timeoutMs: 10_000 });
    if (result.exitCode !== 0) return undefined;
    const parsed: unknown = JSON.parse(result.stdout);
    const listed = Array.isArray(parsed) ? parsed : typeof parsed === "object" && parsed !== null && "views" in parsed && Array.isArray(parsed.views) ? parsed.views.map((entry: unknown) => typeof entry === "object" && entry !== null && "bee" in entry ? entry.bee : entry) : undefined;
    if (listed === undefined || listed.some((row: unknown) => typeof row !== "object" || row === null || !("id" in row) || typeof row.id !== "string")) return undefined;
    return listed as Array<Record<string, unknown>>;
  } catch {
    return undefined;
  }
}

const ID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function rowState(row: Record<string, unknown>): OwnerState {
  const view = typeof row.view === "object" && row.view !== null ? row.view as Record<string, unknown> : undefined;
  const lifecycle = row.lifecycle ?? view?.lifecycle;
  if (row.archived === true || typeof row.archivedAt === "string" || typeof row.archivedAt === "number" || typeof row.archived_at === "string" || row.status === "done" || row.state === "done" || lifecycle === "archived" || lifecycle === "done") return "inactive";
  if (lifecycle === "active" || ["active", "running", "idle", "booting", "stopped", "waiting"].includes(String(row.state ?? row.status))) return "active";
  return "unknown";
}

function stateIn(rows: HiveRows, record: EnvRecord): OwnerState {
  if (rows === undefined) return "unknown";
  const ids = [record.publisher.hive_session, record.publisher.hive_bee].filter((value): value is string => value !== undefined && value !== "");
  for (const id of ids) {
    const row = rows.find((row) => row.id === id);
    if (row !== undefined) return rowState(row);
  }
  const named = record.publisher.hive_bee;
  if (named !== undefined && !ID_SHAPE.test(named)) {
    const matches = rows.filter((row) => row.name === named || row.handle === named);
    if (matches.length === 1) return rowState(matches[0]!);
    if (matches.length > 1) {
      const states = new Set(matches.map(rowState));
      return states.size === 1 ? [...states][0]! : states.has("active") ? "active" : "unknown";
    }
  }
  return ids.some((id) => ID_SHAPE.test(id)) ? "inactive" : "unknown";
}

export function hasOwnerIdentity(record: EnvRecord): boolean {
  return (record.publisher.hive_bee ?? record.publisher.hive_session) !== undefined;
}

export function ownerLookup(): (record: EnvRecord) => Promise<OwnerState> {
  const listings = new Map<string, Promise<HiveRows>>();
  return async (record) => {
    if (!hasOwnerIdentity(record)) return "unknown";
    const host = record.publisher.node_name;
    if (host === undefined && record.publisher.node !== undefined) return "unknown";
    const key = host ?? "";
    let rows = listings.get(key);
    if (rows === undefined) {
      rows = hiveRows(host);
      listings.set(key, rows);
    }
    return stateIn(await rows, record);
  };
}

export function ownerState(record: EnvRecord): Promise<OwnerState> {
  return ownerLookup()(record);
}

export function protectedPreview(record: EnvRecord): boolean {
  return record.pinned === true || record.name === "bench" || record.name === "main-bench" || (record.app === "bench" && record.branch === "main");
}
