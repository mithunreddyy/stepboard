/**
 * The few icons the sidebar uses, drawn for StepBoard on a 16 px grid with a 1.5 px stroke.
 * Decorative only: every control that shows one also has a text label or an aria-label.
 */
type IconProps = { size?: number };

/** Shared SVG wrapper: stroke follows the text color so icons inherit hover and theme. */
function Svg({ size = 16, children }: IconProps & { children: React.ReactNode }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden focusable="false">
      {children}
    </svg>
  );
}

export const PlusIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M8 3.25v9.5M3.25 8h9.5" />
  </Svg>
);

/** A pen over a line: describing a workflow in words. */
export const DescribeIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M10.5 2.75l2.75 2.75L6.5 12.25l-3.25.5.5-3.25z" />
    <path d="M9 13.25h4" />
  </Svg>
);

/** A tray: runs waiting for a decision. */
export const InboxIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M2.75 9.25l1.5-5.5h7.5l1.5 5.5v3.5h-10.5z" />
    <path d="M2.75 9.25h3l.75 1.5h3l.75-1.5h3" />
  </Svg>
);

export const KeyIcon = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="5.5" cy="10.5" r="2.75" />
    <path d="M7.5 8.5l5.25-5.25M11 5l1.75 1.75M9.5 6.5l1.25 1.25" />
  </Svg>
);

export const ClockIcon = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="8" cy="8" r="5.75" />
    <path d="M8 4.75V8l2.25 1.5" />
  </Svg>
);

export const FileIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M4 1.75h5l3 3v9.5H4z" />
    <path d="M9 1.75v3h3M6 8.5h4M6 11h4" />
  </Svg>
);

export const SearchIcon = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="7" cy="7" r="4.25" />
    <path d="M10.25 10.25l3 3" />
  </Svg>
);

/** A window with its left column marked: the sidebar itself. */
export const SidebarIcon = (p: IconProps) => (
  <Svg {...p}>
    <rect x="2.25" y="3" width="11.5" height="10" rx="1.75" />
    <path d="M6.25 3v10" />
  </Svg>
);

/** A hooked arrow turning back: undo. */
export const UndoIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M5.5 3.75L2.75 6.5 5.5 9.25" />
    <path d="M2.75 6.5h6.5a3.75 3.75 0 010 7.5H7" />
  </Svg>
);

/** The mirror of undo. */
export const RedoIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M10.5 3.75l2.75 2.75-2.75 2.75" />
    <path d="M13.25 6.5h-6.5a3.75 3.75 0 000 7.5H9" />
  </Svg>
);

export const MinusIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M3.25 8h9.5" />
  </Svg>
);

/** Four corners: fit the whole board in view. */
export const FitIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M2.75 5.5V2.75H5.5M10.5 2.75h2.75V5.5M13.25 10.5v2.75H10.5M5.5 13.25H2.75V10.5" />
  </Svg>
);

/** A right-pointing triangle: start a run. */
export const PlayIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M4.75 2.9v10.2L12.9 8z" />
  </Svg>
);

/** A clock: past runs. */
export const HistoryIcon = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="8" cy="8" r="5.75" />
    <path d="M8 4.75V8l2.25 1.5" />
  </Svg>
);

/** Cross-hairs: show this step on the board. */
export const LocateIcon = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="8" cy="8" r="4" />
    <path d="M8 1.75v2.5M8 11.75v2.5M1.75 8h2.5M11.75 8h2.5" />
  </Svg>
);

/** A bar with a back-pointing triangle: put the replay scrubber here. */
export const RewindIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M3.25 3.25v9.5" />
    <path d="M12.75 3.5v9L6 8z" />
  </Svg>
);

/** Two overlapping sheets: duplicate. */
export const CopyIcon = (p: IconProps) => (
  <Svg {...p}>
    <rect x="5.25" y="5.25" width="8" height="8" rx="1.5" />
    <path d="M10.75 5.25V3.5a.75.75 0 00-.75-.75H3.5a.75.75 0 00-.75.75V10c0 .41.34.75.75.75h1.75" />
  </Svg>
);

export const TrashIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M2.75 4.25h10.5M6.25 4.25V2.75h3.5v1.5M4.25 4.25l.6 9h6.3l.6-9" />
  </Svg>
);

/** A curved arrow back to the start: run again from this step. */
export const RerunIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M13 8a5 5 0 11-1.6-3.66" />
    <path d="M11.75 1.75v3h-3" />
  </Svg>
);

export const ChevronDownIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M4.25 6.25L8 10l3.75-3.75" />
  </Svg>
);

export const CloseIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M4 4l8 8M12 4l-8 8" />
  </Svg>
);

/**
 * The StepBoard mark (Switchback), in its 16 to 24 px cut: a port, one wire that turns back twice to
 * draw an S, and the card it lands in. Colors come from the board tokens.
 */
export const BrandMark = ({ size = 20 }: IconProps) => (
  <svg className="brand-mark" width={size} height={size} viewBox="0 0 32 32" fill="none" stroke="var(--ink)" strokeWidth="2.9" aria-hidden focusable="false">
    <g transform="translate(-0.45 0.9)">
      <path d="M6.5 25H21a4.5 4.5 0 0 0 0-9H11a4.5 4.5 0 0 1 0-9H22" />
      <circle cx="4.6" cy="25" r="3" fill="var(--ink)" stroke="none" />
      <rect x="23.45" y="4.95" width="5.1" height="4.1" rx="1.15" />
    </g>
  </svg>
);

export { Settings2 as SettingsIcon } from "lucide-react";
