import { describe, it, expect } from "vitest";
import { normalizePath, isSameOrSubPath } from "./normalize-path";

describe("normalizePath", () => {
  it("unifies separators, case and trailing slash", () => {
    expect(normalizePath("C:\\Dev\\Foo\\")).toBe("c:/dev/foo");
    expect(normalizePath("/home/a/")).toBe("/home/a");
  });
});

describe("isSameOrSubPath", () => {
  it("matches same path", () => {
    expect(isSameOrSubPath("/home/code/app", "/home/code/app")).toBe(true);
  });
  it("matches subdirectory", () => {
    expect(isSameOrSubPath("/home/code/app/pkg", "/home/code/app")).toBe(true);
    expect(isSameOrSubPath("C:\\dev\\app\\x", "c:/dev/app")).toBe(true);
  });
  it("rejects sibling with common prefix", () => {
    expect(isSameOrSubPath("/home/code/app-malicious", "/home/code/app")).toBe(false);
  });
  it("rejects parent", () => {
    expect(isSameOrSubPath("/home/code", "/home/code/app")).toBe(false);
  });
});
