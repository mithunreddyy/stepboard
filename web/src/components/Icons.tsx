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
