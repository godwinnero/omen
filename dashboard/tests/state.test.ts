import { describe, expect, it } from "vitest";
import { parseResources, statusForExitCode, validName } from "../server/state.js";

describe("state parsing", () => {
  it("deduplicates and sorts tracked resource lines", () => {
    expect(parseResources("service.core api default\ndeployment.apps web default\nservice.core api default\n"))
      .toEqual(["deployment.apps web default", "service.core api default"]);
  });

  it("maps Omen plan exit codes", () => {
    expect(statusForExitCode(0)).toBe("clean");
    expect(statusForExitCode(1)).toBe("changes");
    expect(statusForExitCode(2)).toBe("error");
    expect(statusForExitCode(null)).toBe("error");
  });

  it("accepts safe state names and rejects paths", () => {
    expect(validName("kind-omen")).toBe(true);
    expect(validName("web.prod_1")).toBe(true);
    expect(validName("../outside")).toBe(false);
    expect(validName(".")).toBe(false);
    expect(validName("a/b")).toBe(false);
    expect(validName("")).toBe(false);
  });
});
