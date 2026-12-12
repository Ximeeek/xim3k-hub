import { describe, expect, it } from "vitest";
import { projectInitials } from "./agentTimeline";

describe("projectInitials", () => {
  it("uses word initials or the first two characters", () => {
    expect(projectInitials("Fish Game")).toBe("FG");
    expect(projectInitials("xim3k_hub")).toBe("XH");
    expect(projectInitials("tiktok-system")).toBe("TS");
    expect(projectInitials("roblox")).toBe("RO");
    expect(projectInitials("")).toBe("?");
  });
});
