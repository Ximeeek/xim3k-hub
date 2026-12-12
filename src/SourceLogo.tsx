import "./source-logo.css";

const accents: Record<string, string> = {
  "bugbounty-forum": "#d9d3eb",
  underc0de: "#d8dfae",
  elhacker: "#c6d9df",
  stackoverflow: "#efd7c6",
  "roblox-studio": "#d3dde8",
  nvd: "#c8dceb",
  githubadvisories: "#ddd6ed",
  osvdev: "#c8dfd0",
};

/** Bundled source identifiers; artwork provenance lives in SOURCE-ARTWORK.md. */
export function SourceLogo({ id, size = "normal" }: {
  id: string;
  size?: "normal" | "large";
}) {
  const original = id === "unknowncheats" || id === "reddit" || id === "stackoverflow";
  const vector = id === "unknowncheats" || id === "stackoverflow";
  return (
    <span className={`source-logo ${size}`} data-source={id}
      style={original && id !== "stackoverflow" ? undefined : { background: accents[id] || "#ddd" }}
      aria-hidden="true">
      {original ? (
        <img src={`/source-logos/${id}.${vector ? "svg" : "png"}`}
          className={vector ? "source-vector-mark" : undefined}
          alt="" draggable={false}
          width={vector ? 64 : 192}
          height={vector ? 64 : 192} />
      ) : id === "nvd" ? (
        <svg viewBox="0 0 40 40" fill="none" stroke="currentColor" strokeWidth="2.3">
          <ellipse cx="20" cy="10" rx="12" ry="5" />
          <path d="M8 10v10c0 6.7 24 6.7 24 0V10M8 20v10c0 6.7 24 6.7 24 0V20" />
        </svg>
      ) : id === "githubadvisories" ? (
        <svg viewBox="0 0 40 40" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinejoin="round">
          <path d="M20 5l13 5v10c0 9-13 15-13 15S7 29 7 20V10zM20 12v11" />
          <circle cx="20" cy="28" r="1.5" fill="currentColor" stroke="none" />
        </svg>
      ) : id === "osvdev" ? (
        <svg viewBox="0 0 40 40" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round">
          <path d="M20 5L5 13l15 8 15-8zM5 21l15 8 15-8M5 29l15 8 15-8" />
        </svg>
      ) : id === "bugbounty-forum" ? (
        <svg viewBox="0 0 40 40" fill="none">
          <path d="M20 5l13 6v10c0 8-13 14-13 14S7 29 7 21V11z"
            stroke="currentColor" strokeWidth="2.5" />
          <path d="M15 17h10v10H15zM17 13l3 4 3-4M11 20h4m10 0h4m-18 5h4m10 0h4m-9-8v10"
            stroke="currentColor" strokeWidth="2" />
        </svg>
      ) : id === "roblox-studio" ? (
        <svg viewBox="0 0 40 40" fill="none">
          <rect x="9" y="9" width="22" height="22" rx="3" transform="rotate(15 20 20)"
            stroke="currentColor" strokeWidth="2.5" />
          <rect x="16.5" y="16.5" width="7" height="7" transform="rotate(15 20 20)"
            fill="currentColor" />
        </svg>
      ) : id === "underc0de" ? (
        <span className="mono-logo">u<span>0</span></span>
      ) : (
        <span className="code-logo">e<span>_</span></span>
      )}
    </span>
  );
}
