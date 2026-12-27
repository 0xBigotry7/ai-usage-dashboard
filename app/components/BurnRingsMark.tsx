import { useId } from "react";

/** Solar Liquid Glass BurnRings vector mark shared across web chrome. */
export function BurnRingsMark() {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const bg = `${uid}-bg`;
  const dome = `${uid}-dome`;
  const aura = `${uid}-aura`;
  const rim = `${uid}-rim`;
  const outer = `${uid}-outer`;
  const inner = `${uid}-inner`;

  return (
    <svg
      viewBox="0 0 128 128"
      width="100%"
      height="100%"
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <linearGradient id={bg} x1="0.15" y1="0" x2="0.85" y2="1">
          <stop offset="0%" stopColor="#1b2230" />
          <stop offset="50%" stopColor="#0d1119" />
          <stop offset="100%" stopColor="#06080d" />
        </linearGradient>
        <linearGradient id={dome} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#ffffff" stopOpacity="0.22" />
          <stop offset="52%" stopColor="#ffffff" stopOpacity="0.04" />
          <stop offset="100%" stopColor="#ffffff" stopOpacity="0" />
        </linearGradient>
        <radialGradient id={aura} cx="46%" cy="38%" r="58%">
          <stop offset="0%" stopColor="#f59e0b" stopOpacity="0.24" />
          <stop offset="62%" stopColor="#ea580c" stopOpacity="0.06" />
          <stop offset="100%" stopColor="#ea580c" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={rim} x1="0" y1="0" x2="0.5" y2="1">
          <stop offset="0%" stopColor="#ffffff" stopOpacity="0.38" />
          <stop offset="35%" stopColor="#fed7aa" stopOpacity="0.14" />
          <stop offset="100%" stopColor="#ffffff" stopOpacity="0.08" />
        </linearGradient>
        <linearGradient id={outer} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#fef08a" />
          <stop offset="44%" stopColor="#f59e0b" />
          <stop offset="100%" stopColor="#ea580c" />
        </linearGradient>
        <linearGradient id={inner} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#f0f9ff" />
          <stop offset="45%" stopColor="#7dd3fc" />
          <stop offset="100%" stopColor="#0ea5e9" />
        </linearGradient>
      </defs>
      <rect width="128" height="128" rx="29" fill={`url(#${bg})`} />
      <rect width="128" height="128" rx="29" fill={`url(#${aura})`} />
      <path
        d="M 30 2 H 98 A 27 27 0 0 1 125 29 V 44 Q 64 62 3 44 V 29 A 27 27 0 0 1 30 2 Z"
        fill={`url(#${dome})`}
      />
      <rect
        x="1.2"
        y="1.2"
        width="125.6"
        height="125.6"
        rx="27.8"
        fill="none"
        stroke={`url(#${rim})`}
        strokeWidth="2.4"
      />
      <g transform="rotate(-90 64 64)" fill="none" strokeLinecap="round">
        <circle cx="64" cy="64" r="40.5" stroke="#f59e0b" strokeOpacity="0.19" strokeWidth="14" />
        <circle cx="64" cy="64" r="40.5" stroke={`url(#${outer})`} strokeWidth="14" strokeDasharray="193 255" />
        <circle cx="64" cy="64" r="22.4" stroke="#38bdf8" strokeOpacity="0.19" strokeWidth="9" />
        <circle cx="64" cy="64" r="22.4" stroke={`url(#${inner})`} strokeWidth="9" strokeDasharray="84.5 141" />
      </g>
      <circle cx="36.3" cy="93.5" r="6.8" fill="#ffffff" stroke="#090c12" strokeWidth="2.2" />
    </svg>
  );
}
