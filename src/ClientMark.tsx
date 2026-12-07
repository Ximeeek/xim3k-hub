import { Plug } from "lucide-react";

type ClientLogo = { src: string; format: "mask" | "image" };

const logos: Record<string, ClientLogo> = {
  claude: { src: new URL("./assets/clients/claude.svg", import.meta.url).href, format: "mask" },
  codex: { src: new URL("./assets/clients/codex.svg", import.meta.url).href, format: "mask" },
  antigravity: { src: new URL("./assets/clients/antigravity.svg", import.meta.url).href, format: "mask" },
  cursor: { src: new URL("./assets/clients/cursor.svg", import.meta.url).href, format: "mask" },
  copilot: { src: new URL("./assets/clients/copilot.svg", import.meta.url).href, format: "mask" },
  vscode: { src: new URL("./assets/clients/vscode.png", import.meta.url).href, format: "image" },
  windsurf: { src: new URL("./assets/clients/windsurf.svg", import.meta.url).href, format: "mask" },
  gemini: { src: new URL("./assets/clients/gemini.svg", import.meta.url).href, format: "mask" },
  cline: { src: new URL("./assets/clients/cline.svg", import.meta.url).href, format: "mask" },
  roo: { src: new URL("./assets/clients/roo.svg", import.meta.url).href, format: "mask" },
  zed: { src: new URL("./assets/clients/zed.png", import.meta.url).href, format: "image" },
  continue: { src: new URL("./assets/clients/continue.svg", import.meta.url).href, format: "mask" },
  devin: { src: new URL("./assets/clients/devin.svg", import.meta.url).href, format: "mask" },
};

export function ClientMark({ id, running = false, name }: { id: string; running?: boolean; name?: string }) {
  // The product owns the mark: cline-cursor is Cline, not Cursor.
  const product = id.toLowerCase().split("-")[0];
  const logo = Object.hasOwn(logos, product) ? logos[product] : undefined;
  const brand = logo ? product : "other";
  return (
    <span className={`ai-client-mark mark-${brand}`} data-brand={brand}
      aria-hidden={running ? undefined : true}
      role={running ? "img" : undefined}
      aria-label={running ? `${name || id} is running` : undefined}
      title={running ? "Client is running. This does not indicate an active MCP call." : undefined}>
      {logo?.format === "mask" ? (
        <span
          className="ai-client-logo-mask"
          style={{ maskImage: `url("${logo.src}")`, WebkitMaskImage: `url("${logo.src}")` }}
        />
      ) : logo ? (
        <img className="ai-client-logo-image" src={logo.src} alt="" draggable={false} />
      ) : (
        <Plug size={22} strokeWidth={1.7} />
      )}
      {running && <span className="ai-client-running-dot" aria-hidden="true" />}
    </span>
  );
}
