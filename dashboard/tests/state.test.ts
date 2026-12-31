import { describe, expect, it } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { appDirectory, detectSourceFormat, parseResources, statusForExitCode, validContext, validName } from "../server/state.js";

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

  it("maps ARN-style kube contexts to safe state directories", () => {
    const context = "arn:aws:eks:eu-west-1:123456789012:cluster/prod";
    expect(validContext(context)).toBe(true);
    expect(appDirectory("/state", context, "web-prod")).toBe(`/state/~${Buffer.from(context).toString("hex")}/web-prod`);
    expect(validContext("bad\ncontext")).toBe(false);
  });

  it("detects manifest, Kustomize, and Helm sources", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omen-formats-"));
    try {
      const yaml = path.join(root, "app.yml");
      await writeFile(yaml, "kind: Service\n");
      const nero = path.join(root, "app.nero");
      await writeFile(nero, "emit service(\"app\")\n");
      const kustomize = path.join(root, "overlay");
      await mkdir(kustomize);
      await writeFile(path.join(kustomize, "kustomization.yaml"), "resources: []\n");
      const helm = path.join(root, "chart");
      await mkdir(helm);
      await writeFile(path.join(helm, "Chart.yaml"), "apiVersion: v2\nname: demo\nversion: 1.0.0\n");
      const mixed = path.join(root, "mixed");
      await mkdir(mixed);
      await writeFile(path.join(mixed, "Kustomization"), "resources: []\n");
      await writeFile(path.join(mixed, "Chart.yaml"), "apiVersion: v2\nname: demo\nversion: 1.0.0\n");
      expect(await detectSourceFormat(nero)).toBe("nero");
      expect(await detectSourceFormat(yaml)).toBe("yaml");
      expect(await detectSourceFormat(kustomize)).toBe("kustomize");
      expect(await detectSourceFormat(path.join(kustomize, "kustomization.yaml"))).toBe("kustomize");
      expect(await detectSourceFormat(helm)).toBe("helm");
      expect(await detectSourceFormat(path.join(helm, "Chart.yaml"))).toBe("helm");
      await expect(detectSourceFormat(mixed)).rejects.toThrow(/both Kustomize and Helm/);
      expect(await detectSourceFormat(root)).toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
