import { describe, expect, it } from "vitest";
import { BUG_DESCRIPTION_LIMIT, BUG_TITLE_LIMIT, bugReportUrl, bugTargets } from "./bugReport";

describe("GitHub bug-report drafts", () => {
  const catalog = [{ id: "reddit", name: "Reddit", repository: "https://github.com/Ximeeek/reddit-hacking-mcp" }];
  it("routes the hub and catalog MCPs to their own issue tracker", () => {
    const targets = bugTargets(catalog);
    expect(new URL(bugReportUrl(targets[0], "Hub update", "Stopped downloading")).pathname).toBe("/Ximeeek/xim3k-hub/issues/new");
    expect(new URL(bugReportUrl(targets[1], "Search", "Empty results")).pathname).toBe("/Ximeeek/reddit-hacking-mcp/issues/new");
  });
  it("encodes Unicode, newlines and query-looking text as draft content", () => {
    const title = "Łączenie & labels=admin # ?";
    const description = "first line\nsecond & assignee=someone";
    const url = new URL(bugReportUrl(bugTargets(catalog)[1], title, description));
    expect(url.searchParams.get("title")).toBe(title);
    expect(url.searchParams.get("body")).toContain(description);
    expect([...url.searchParams.keys()]).toEqual(["title", "body"]);
    expect(url.hash).toBe("");
  });
  it("rejects blank and oversized drafts before opening the browser", () => {
    const target = bugTargets([])[0];
    expect(() => bugReportUrl(target, " ", "detail")).toThrow("Add a title");
    expect(() => bugReportUrl(target, "title", "\n")).toThrow("Add a title");
    expect(() => bugReportUrl(target, "x".repeat(BUG_TITLE_LIMIT + 1), "detail")).toThrow("Shorten");
    expect(() => bugReportUrl(target, "title", "x".repeat(BUG_DESCRIPTION_LIMIT + 1))).toThrow("Shorten");
  });
  it("ignores URLs outside the repository contract and removes duplicate targets", () => {
    const values = bugTargets([...catalog, ...catalog,
      { id: "spoof", name: "Spoof", repository: "https://github.com.evil/Ximeeek/reddit-hacking-mcp" },
      { id: "path", name: "Path", repository: "https://github.com/Ximeeek/reddit-hacking-mcp/issues/new" },
    ]);
    expect(values.map((value) => value.value)).toEqual(["hub", "mcp:reddit"]);
    expect(() => bugReportUrl({ ...values[0], repository: "https://evil.example" }, "title", "details")).toThrow("Choose a project");
  });
  it("includes only user draft text and a blank reproduction template", () => {
    const url = new URL(bugReportUrl(bugTargets([])[0], "  test  ", "  detail  "));
    expect(url.searchParams.get("title")).toBe("test");
    expect(url.searchParams.get("body")).toBe("## What happened\n\ndetail\n\n## Expected behavior\n\n\n## Steps to reproduce\n\n");
  });
});
