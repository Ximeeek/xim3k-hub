import { describe, expect, it } from "vitest";
import { displayLocalPath } from "./privacy";

describe("private path display", () => {
  it("hides account names while preserving the useful destination", () => {
    expect(displayLocalPath("C:\\Users\\example\\.codex\\config.toml"))
      .toBe("%USERPROFILE%\\.codex\\config.toml");
    expect(displayLocalPath("/home/example/.config/client.json"))
      .toBe("~/.config/client.json");
    expect(displayLocalPath("/Users/example/Library/client.json"))
      .toBe("~/Library/client.json");
    expect(displayLocalPath("C:" + "\\Users\\" + "First Last" + "\\.codex\\config.toml"))
      .toBe("%USERPROFILE%\\.codex\\config.toml");
  });

  it("redacts embedded paths without changing shared installations", () => {
    expect(displayLocalPath("Found at C:/Users/example/AppData/Local/client.exe"))
      .toBe("Found at %USERPROFILE%/AppData/Local/client.exe");
    expect(displayLocalPath("C:\\Program Files\\nodejs\\node.exe"))
      .toBe("C:\\Program Files\\nodejs\\node.exe");
  });
});
