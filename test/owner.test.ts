import { afterEach, describe, expect, it, vi } from "vitest";
import path from "node:path";
import { ownerState } from "../src/owner.js";
import { fakeExecutable, record, tempDir } from "./helpers.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

async function hiveListing(views: unknown[]): Promise<void> {
  const dir = await tempDir("owner-hive");
  await fakeExecutable(dir, "hive", `echo '${JSON.stringify({ views })}'`);
  vi.stubEnv("PATH", `${dir}${path.delimiter}${process.env.PATH ?? ""}`);
}

describe("ownerState over the hive views listing", () => {
  it("is inactive only for an archived or missing bee, never for one scaled to zero", async () => {
    await hiveListing([
      { bee: { id: "stopped", lifecycle: "active", archivedAt: null }, runtime: { state: "stopped", exitCause: "stopped_by_system" } },
      { bee: { id: "running", lifecycle: "active", archivedAt: null }, runtime: { state: "running" } },
      { bee: { id: "archived", lifecycle: "archived", archivedAt: 1796000000000 }, runtime: { state: "stopped" } },
    ]);
    const of = (id: string) => ownerState(record({ publisher: { hive_bee: id, user: "tester" } }));
    expect(await of("stopped")).toBe("active");
    expect(await of("running")).toBe("active");
    expect(await of("archived")).toBe("inactive");
    expect(await of("gone")).toBe("inactive");
  });
});
