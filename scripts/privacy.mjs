import os from "node:os";

/** Remove machine-specific locations before writing evidence for publication. */
export function publicText(value, roots = [process.cwd(), os.homedir()]) {
  let text = String(value);
  for (const root of [...roots].filter(Boolean).sort((a, b) => b.length - a.length)) {
    for (const variant of new Set([root, root.replaceAll("\\", "/"), root.replaceAll("\\", "\\\\")])) {
      text = text.split(variant).join("[local-path]");
    }
  }
  return text
    .replace(/[A-Z]:[\\/]+Users[\\/]+[^\\/\r\n"<>]+/gi, "[user-home]")
    .replace(/\/(?:Users|home)\/[^/\r\n"<>]+/g, "[user-home]");
}

export function publicReport(value) {
  return JSON.parse(JSON.stringify(value, (key, item) => {
    if (typeof item === "string" && /token|password|secret|credential|authorization|cookie|api.?key|private.?key/i.test(key)) {
      return "[redacted]";
    }
    // Assertions, exceptions and browser errors can include arbitrary secrets.
    if (key === "error" && item) return "[error details withheld for privacy]";
    if (key === "pageErrors" && Array.isArray(item)) {
      return item.map(() => "[browser error details withheld for privacy]");
    }
    return typeof item === "string" ? publicText(item) : item;
  }));
}

/** Mask local launch commands and private locations in publishable screenshots. */
export async function privateScreenshot(page, options) {
  return page.screenshot({
    ...options,
    mask: [
      ...(options.mask || []),
      page.locator(".config-code:visible, .runtime-path:visible, .ai-config-location code:visible, .ai-detection-evidence:visible, .ai-inline-problem:visible"),
    ],
    maskColor: "#d9d8d2",
  });
}
