import { afterEach, describe, expect, it, vi } from "vitest";
import path from "node:path";
import { ownerState } from "../src/owner.js";
import type { Publisher } from "../src/types.js";
import { fakeExecutable, record, tempDir } from "./helpers.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

const STOPPED = "a98aa947-0000-4000-8000-000000000001";
const RUNNING = "a98aa947-0000-4000-8000-000000000002";
const ARCHIVED = "a98aa947-0000-4000-8000-000000000003";
const GONE = "a98aa947-0000-4000-8000-000000000004";

async function hiveListing(views: unknown[]): Promise<void> {
  const dir = await tempDir("owner-hive");
  await fakeExecutable(dir, "hive", `echo '${JSON.stringify({ views })}'`);
  vi.stubEnv("PATH", `${dir}${path.delimiter}${process.env.PATH ?? ""}`);
}

const of = (publisher: Omit<Publisher, "user">) => ownerState(record({ publisher: { ...publisher, user: "tester" } }));

describe("ownerState over the hive views listing", () => {
  it("matches a publisher by its session id, as Honeybee records it, and never calls one scaled to zero inactive", async () => {
    await hiveListing([
      { bee: { id: STOPPED, name: "3d-build-new-scene", handle: "CL.0101", lifecycle: "active", archivedAt: null }, runtime: { state: "stopped", exitCause: "stopped_by_system" } },
      { bee: { id: RUNNING, name: "running-bee", lifecycle: "active", archivedAt: null }, runtime: { state: "running" } },
      { bee: { id: ARCHIVED, name: "archived-bee", lifecycle: "archived", archivedAt: 1796000000000 }, runtime: { state: "stopped" } },
      { bee: { id: "a98aa947-0000-4000-8000-000000000005", name: "reused", lifecycle: "archived", archivedAt: 1 } },
      { bee: { id: "a98aa947-0000-4000-8000-000000000006", name: "reused", lifecycle: "active", archivedAt: null } },
    ]);
    expect(await of({ hive_bee: "3d-build-new-scene", hive_session: STOPPED })).toBe("active");
    expect(await of({ hive_bee: "running-bee", hive_session: RUNNING })).toBe("active");
    expect(await of({ hive_bee: "archived-bee", hive_session: ARCHIVED })).toBe("inactive");
    expect(await of({ hive_bee: "long-gone", hive_session: GONE })).toBe("inactive");
    expect(await of({ hive_bee: "3d-build-new-scene" })).toBe("active");
    expect(await of({ hive_bee: "CL.0101" })).toBe("active");
    expect(await of({ hive_bee: "reused" })).toBe("active");
    expect(await of({ hive_bee: "never-heard-of" })).toBe("unknown");
    expect(await of({ hive_bee: STOPPED })).toBe("active");
  });

  it("is unknown, never gone, when hive list fails", async () => {
    const dir = await tempDir("owner-hive-down");
    await fakeExecutable(dir, "hive", "exit 3");
    vi.stubEnv("PATH", `${dir}${path.delimiter}${process.env.PATH ?? ""}`);
    expect(await of({ hive_bee: "long-gone", hive_session: GONE })).toBe("unknown");
  });
});
