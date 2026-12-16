import type { TimeProvider } from "./types";

// Drawn rather than imported: marks that read at 12px and tell the providers
// apart at a glance — Claude's radial burst, Codex's six-lobed knot, Antigravity's four-point star.
const CLAUDE_RAYS = [0, 45, 90, 135, 180, 225, 270, 315];

export function ProviderIcon({ provider, size = 12 }: { provider: TimeProvider; size?: number }) {
  if (provider === "calendar") {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
        <rect x="2.5" y="6" width="13.5" height="12" rx="2.5" fill="none" stroke="currentColor" strokeWidth="2.1" />
        <path
          d="M16 10.2l5.5-3.2v10L16 13.8z"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.1"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  if (provider === "manual") {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" strokeWidth="2.2" />
        <path d="M12 7v5l3.5 2" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  if (provider === "antigravity") {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
        <path
          d="M12 1.8C12 8.2 15.8 12 22.2 12C15.8 12 12 15.8 12 22.2C12 15.8 8.2 12 1.8 12C8.2 12 12 8.2 12 1.8Z"
          fill="currentColor"
        />
      </svg>
    );
  }
  if (provider === "codex") {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
        {[0, 60, 120].map((a) => (
          <ellipse
            key={a}
            cx="12"
            cy="12"
            rx="4.1"
            ry="10"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            transform={`rotate(${a} 12 12)`}
          />
        ))}
      </svg>
    );
  }
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      {CLAUDE_RAYS.map((a, i) => (
        <line
          key={a}
          x1="12"
          y1="12"
          x2="12"
          y2={i % 2 === 0 ? 1.5 : 4}
          stroke="currentColor"
          strokeWidth={i % 2 === 0 ? 3 : 2.4}
          strokeLinecap="round"
          transform={`rotate(${a} 12 12)`}
        />
      ))}
    </svg>
  );
}

export const PROVIDER_LABEL: Record<string, string> = {
  claude: "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
  opencode: "OpenCode",
  manual: "Manual",
  calendar: "Google Meet",
};
