import { describe, it, expect } from "vitest";
import { formatConflictTimestamp } from "src/diff2/strip-conflict-suffix";

describe("formatConflictTimestamp — FS-safe isoTimestamp → readable for display", () => {
  it("YYYY-MM-DDTHH-MM-SSZ → YYYY-MM-DD HH:MM:SS (same numbers)", () => {
    expect(formatConflictTimestamp("2026-06-05T10-31-30Z")).toBe("2026-06-05 10:31:30");
  });
  it("tolerates a missing trailing Z", () => {
    expect(formatConflictTimestamp("2026-06-05T10-31-30")).toBe("2026-06-05 10:31:30");
  });
  it("leaves an already-formatted / unexpected / empty string untouched", () => {
    expect(formatConflictTimestamp("2026-06-05 10:31:30")).toBe("2026-06-05 10:31:30");
    expect(formatConflictTimestamp("")).toBe("");
    expect(formatConflictTimestamp("whatever")).toBe("whatever");
  });
});
