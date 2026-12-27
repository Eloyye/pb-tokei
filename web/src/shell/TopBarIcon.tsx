const icons = {
  Matches: (
    <>
      <g transform="rotate(43 12 12)">
        <path d="M9 2h6c2 0 3 1.5 3 3.5v5c0 2.5-2.4 4.5-4.5 5v6h-3v-6C8.4 15 6 13 6 10.5v-5C6 3.5 7 2 9 2Z" />
        <path d="M8 13.8h8" />
      </g>
      <circle cx="18.7" cy="18.6" r="2.65" />
    </>
  ),
  Players: (
    <>
      <circle cx="12" cy="7.1" r="4.1" />
      <path d="M4.5 21v-1.7c0-3.3 2.9-5.1 7.5-5.1s7.5 1.8 7.5 5.1V21" />
    </>
  ),
  Teams: (
    <>
      <circle cx="8.5" cy="7.6" r="3.6" />
      <path d="M1.8 20.5v-1.4c0-3.1 2.6-4.9 6.7-4.9s6.7 1.8 6.7 4.9v1.4M15.1 4.3a3.6 3.6 0 0 1 0 6.7m2.7 3.5c2.8.7 4.4 2.2 4.4 4.6v1.4" />
    </>
  ),
  Leaderboard: (
    <path d="M6.3 3h11.4v4.8c0 4-2.6 7.2-5.7 7.2s-5.7-3.2-5.7-7.2zM6 5H2.2c0 4 1.4 6 5.1 6.4M18 5h3.8c0 4-1.4 6-5.1 6.4M12 15v4.7M8 21h8" />
  ),
  Compare: (
    <path d="M12 2v20M3 5.5h5M6 12h2m-6 6.5h6M16 5.5h2M16 12h6m-6 6.5h4" strokeWidth="2.3" />
  ),

  calibrate: (
    <>
      <circle cx="12" cy="12" r="7.5" />
      <path d="M12 2v5m0 10v5M2 12h5m10 0h5" />
      <circle cx="12" cy="12" r="1.3" fill="currentColor" stroke="none" />
    </>
  ),
  annotate: (
    <path d="M3 21l1.2-5.2L16.8 3.2a2.2 2.2 0 0 1 3.1 0l.9.9a2.2 2.2 0 0 1 0 3.1L8.2 19.8zM14.5 5.5l4 4" />
  ),
  review: (
    <>
      <path d="M1.5 12S5.2 4.8 12 4.8 22.5 12 22.5 12 18.8 19.2 12 19.2 1.5 12 1.5 12Z" />
      <circle cx="12" cy="12" r="3.25" />
    </>
  ),
  label: (
    <>
      <circle cx="12" cy="12" r="9.5" />
      <g fill="currentColor" stroke="none">
        <circle cx="12" cy="12" r="1.65" />
        <circle cx="12" cy="6.4" r="1.35" />
        <circle cx="12" cy="17.6" r="1.35" />
        <circle cx="7.2" cy="9.2" r="1.35" />
        <circle cx="7.2" cy="14.8" r="1.35" />
        <circle cx="16.8" cy="9.2" r="1.35" />
        <circle cx="16.8" cy="14.8" r="1.35" />
      </g>
    </>
  ),
  report: <path d="M3 3v18h18M8 16v-5m5 5V4m5 12V8" />,
  help: (
    <>
      <circle cx="12" cy="12" r="9.5" />
      <path d="M9 9a3 3 0 1 1 4.6 2.5Q12 12.5 12 14" />
      <circle cx="12" cy="17.3" r="1.1" fill="currentColor" stroke="none" />
    </>
  ),
  settings: (
    <>
      <path d="M10.4 2h3.2l.6 2.4 1.7.7L18 3.8l2.2 2.2-1.3 2.1.7 1.7 2.4.6v3.2l-2.4.6-.7 1.7 1.3 2.1-2.2 2.2-2.1-1.3-1.7.7-.6 2.4h-3.2l-.6-2.4-1.7-.7L6 20.2 3.8 18l1.3-2.1-.7-1.7-2.4-.6v-3.2l2.4-.6.7-1.7L3.8 6 6 3.8l2.1 1.3 1.7-.7z" />
      <circle cx="12" cy="12" r="3.3" />
    </>
  ),
};

export function TopBarIcon({ name }: { name: keyof typeof icons }) {
  return (
    <svg
      aria-hidden="true"
      width="1.25rem"
      height="1.25rem"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {icons[name]}
    </svg>
  );
}

export function TabLabel({ name, label }: { name: keyof typeof icons; label: string }) {
  return (
    <>
      <TopBarIcon name={name} />
      <span className="tab-label">
        <span>{label}</span>
      </span>
      <svg aria-hidden="true" className="tab-hump" viewBox="0 0 44 10" preserveAspectRatio="none">
        <path d="M0 10 C14 10 10 0 22 0 S30 10 44 10" />
      </svg>
    </>
  );
}

export function TabBall() {
  return (
    <svg
      aria-hidden="true"
      className="tab-ball"
      viewBox="0 0 24 24"
      onTransitionRun={(event) => {
        if (event.nativeEvent.propertyName !== "translate") return;
        event.currentTarget.animate(
          [
            { transform: "translateY(0)", easing: "ease-out" },
            { transform: "translateY(-110%)", offset: 0.31, easing: "ease-in" },
            { transform: "translateY(-100%)", offset: 0.58 },
            { transform: "translateY(16%)", offset: 0.71, easing: "ease-out" },
            { transform: "translateY(-24%)", offset: 0.85, easing: "ease-in-out" },
            { transform: "translateY(0)" },
          ],
          520,
        );
      }}
    >
      <circle cx="12" cy="12" r="12" fill="currentColor" />
      <path
        d="M5 12h.1M12 5h.1M12 12h.1M12 19h.1M19 12h.1"
        stroke="var(--app)"
        strokeWidth="4"
        strokeLinecap="round"
      />
    </svg>
  );
}
