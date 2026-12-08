import { describe, expect, it } from "vitest";
import { applySetupProfile, selectedSetupProfile, setupError } from "./setupModel";
import spec from "../src-tauri/resources/reddit.setup.json";

describe("MCP setup profiles", () => {
  it("selects a credential-free default and preserves unrelated settings", () => {
    expect(selectedSetupProfile(spec, {})).toBe("archive");
    const env = applySetupProfile({ REDDIT_CACHE: "off", REDDIT_ACCESS_TOKEN: "synthetic" }, spec.profiles[0]);
    expect(env.REDDIT_CACHE).toBe("off");
    expect(env.REDDIT_ACCESS_TOKEN).toBeUndefined();
    expect(env.REDDIT_SEARCH_BACKEND).toBe("arctic");
  });
  it("requires the chosen credential alternative and retains unknown configurations", () => {
    expect(setupError(spec, "oauth-token", {})).toContain("Reddit OAuth access token is required");
    expect(setupError(spec, "oauth-token", { REDDIT_ACCESS_TOKEN: "synthetic" })).toBe("");
    expect(setupError(spec, "oauth-app", { REDDIT_CLIENT_ID: "synthetic" })).toContain("client secret is required");
    expect(selectedSetupProfile(spec, { REDDIT_SEARCH_BACKEND: "local" })).toBe("custom");
  });
});
