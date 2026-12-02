import { describe, it, expect } from "vitest";
import { formatAge, formatSize } from "./format";

describe("format", () => {
  const H = 3_600_000;
  it("formatAge", () => {
    expect(formatAge(1000, 1000 + 10 * 60_000)).toBe("just now");
    expect(formatAge(0, 5 * H)).toBe("5h ago");
    expect(formatAge(0, 50 * H)).toBe("2d ago");
  });
  it("formatSize", () => {
    expect(formatSize(0)).toBe("");
    expect(formatSize(512)).toBe("512B");
    expect(formatSize(2048)).toBe("2KB");
    expect(formatSize(3 * 1024 * 1024)).toBe("3.0MB");
  });
});
