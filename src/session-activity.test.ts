import { describe, it, expect } from "vitest";
import { activityDetail, activityLabel, formatDuration, needsUser, parseActivityStatus } from "./session-activity";

describe("session-activity", () => {
  it("parseActivityStatus accepts only the four CLI values", () => {
    expect(["busy", "shell", "idle", "waiting"].map(parseActivityStatus)).toEqual(["busy", "shell", "idle", "waiting"]);
    expect(parseActivityStatus("thinking")).toBeUndefined();
    expect(parseActivityStatus(3)).toBeUndefined();
    expect(parseActivityStatus(undefined)).toBeUndefined();
  });

  it("needsUser: everything but busy; unknown = no", () => {
    expect(needsUser({ status: "busy" })).toBe(false);
    expect(needsUser({ status: "waiting" })).toBe(true);
    expect(needsUser({ status: "idle" })).toBe(true);
    expect(needsUser({ status: "shell" })).toBe(true);
    expect(needsUser(undefined)).toBe(false);
  });

  it("activityLabel", () => {
    expect(activityLabel({ status: "busy" })).toBe("working");
    expect(activityLabel({ status: "waiting", waitingFor: "input needed" })).toBe("needs you: input needed");
    expect(activityLabel({ status: "waiting" })).toBe("needs you");
    expect(activityLabel({ status: "idle" })).toBe("your turn");
    expect(activityLabel({ status: "shell" })).toBe("your turn · background task");
  });

  it("activityDetail with duration", () => {
    expect(activityDetail({ status: "busy", since: 0 }, 90_000)).toBe("working · for 1 min");
    expect(activityDetail({ status: "waiting", waitingFor: "dialog open" }, 0)).toBe("waiting for you (dialog open)");
  });

  it("formatDuration", () => {
    expect(formatDuration(-5)).toBe("0s");
    expect(formatDuration(45_000)).toBe("45s");
    expect(formatDuration(12 * 60_000)).toBe("12 min");
    expect(formatDuration((3 * 60 + 5) * 60_000)).toBe("3h 05m");
    expect(formatDuration(3 * 24 * 3_600_000)).toBe("3d");
  });
});
