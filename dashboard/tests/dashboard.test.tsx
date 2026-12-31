// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Dashboard } from "../src/ui/Dashboard.js";

const app = { context: "kind-omen", name: "k8s", source: "/tmp/k8s.nero", resourceCount: 1, status: "changes" };
const secondApp = { context: "kind-omen", name: "api", source: "/tmp/api.nero", resourceCount: 0, status: "clean" };
const detail = { ...app, resources: ["deployment/web default"], plan: { output: "~ deployment/web\n", exitCode: 1, status: "changes", token: "plan-1" } };
const versions = [{ version: 1, modifiedAt: "2026-12-30T12:00:00.000Z" }];
let config = "kind: Deployment\n";

function response(body: unknown, status = 200) {
  return Promise.resolve({ ok: status >= 200 && status < 300, status, json: async () => body });
}

beforeEach(() => {
  config = "kind: Deployment\n";
  window.localStorage.clear();
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/apps") return response([app, secondApp]);
    if (url.endsWith("/history") && init?.method !== "PUT") return response(versions);
    if (url.endsWith("/config") && init?.method === "PUT") {
      config = JSON.parse(String(init.body)).content;
      return response({ content: config });
    }
    if (url.endsWith("/config")) return response({ content: config });
    if (url === "/api/apps/kind-omen/k8s") return response(detail);
    if (url === "/api/apps/kind-omen/api") return response({ ...secondApp, resources: [], plan: { output: "No changes\n", exitCode: 0, status: "clean" } });
    if (url.endsWith("/apply")) return response({ output: "Applied", exitCode: 0, status: "clean" });
    return response({ error: "Not found" }, 404);
  }));
});

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

async function openApp(user: ReturnType<typeof userEvent.setup>) {
  await waitFor(() => expect(screen.getByRole("status").textContent).toMatch(/Updated/));
  await user.click(screen.getAllByRole("button", { name: /k8s/ })[0]);
  await screen.findByRole("tab", { name: /plan overview/i });
}

describe("dashboard interactions", () => {
  it("removes the duplicate top navigation and supports keyboard tab switching", async () => {
    const user = userEvent.setup();
    render(<Dashboard />);
    await openApp(user);
    expect(screen.queryByRole("navigation", { name: "Dashboard navigation" })).toBeNull();
    const planTab = screen.getByRole("tab", { name: /plan overview/i });
    planTab.focus();
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("tab", { name: "Config" }).getAttribute("aria-selected")).toBe("true");
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("tabpanel", { name: /history/i })).toBeTruthy();
  });

  it("saves configuration edits and leaves them requiring a fresh plan", async () => {
    const user = userEvent.setup();
    render(<Dashboard />);
    await openApp(user);
    await user.click(screen.getByRole("tab", { name: "Config" }));
    const editor = await screen.findByRole("textbox", { name: "Application configuration" });
    await user.clear(editor);
    await user.type(editor, "kind: Service");
    await user.click(screen.getByRole("button", { name: "Save config" }));
    expect((await screen.findByText("Config saved. Re-plan to review changes before applying.")).textContent).toContain("Config saved");
    expect((screen.getByRole("button", { name: "Save config" }) as HTMLButtonElement).disabled).toBe(true);
    expect(vi.mocked(fetch)).toHaveBeenCalledWith("/api/apps/kind-omen/k8s/config", expect.objectContaining({ method: "PUT" }));
  });

  it("asks before discarding edits when switching apps", async () => {
    const user = userEvent.setup();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    render(<Dashboard />);
    await openApp(user);
    await user.click(screen.getByRole("tab", { name: "Config" }));
    const editor = await screen.findByRole("textbox", { name: "Application configuration" });
    await user.type(editor, "replicas: 2");
    await user.click(screen.getByRole("button", { name: /api/ }));
    expect(confirm).toHaveBeenCalledWith("Discard the unsaved config edits before switching apps?");
    expect(screen.getByRole("heading", { name: "k8s." })).toBeTruthy();
  });

  it("keeps apply behind its named context confirmation", async () => {
    const user = userEvent.setup();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    render(<Dashboard />);
    await openApp(user);
    await user.click(screen.getByRole("button", { name: "Apply changes" }));
    expect(confirm).toHaveBeenCalledWith('Apply this plan to context “kind-omen” for app “k8s”?');
    expect(vi.mocked(fetch)).not.toHaveBeenCalledWith("/api/apps/kind-omen/k8s/apply", expect.anything());
  });

  it("announces API connection failures with a useful recovery hint", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    render(<Dashboard />);
    expect((await screen.findByRole("alert")).textContent).toMatch(/Dashboard API is unreachable/);
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("Refresh failed"));
  });
});
