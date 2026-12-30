/** The line icons of the app, inline so the strict CSP needs no exception. */
import type { ReactNode } from "react";

function Icon({ children, size = 18 }: { children: ReactNode; size?: number }) {
  return (
    <svg
      className="icon"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  );
}

export const BackIcon = () => (
  <Icon size={20}>
    <path d="M15 18l-6-6 6-6" />
  </Icon>
);
export const BriefingIcon = () => (
  <Icon>
    <rect x="3" y="4" width="18" height="16" rx="2" />
    <path d="M15 4v16" />
  </Icon>
);
export const SearchIcon = () => (
  <Icon>
    <circle cx="11" cy="11" r="7" />
    <path d="M20 20l-4-4" />
  </Icon>
);
export const CloseIcon = () => (
  <Icon size={14}>
    <path d="M6 6l12 12M18 6L6 18" />
  </Icon>
);
export const MoreIcon = () => (
  <Icon>
    <circle cx="5" cy="12" r="1" />
    <circle cx="12" cy="12" r="1" />
    <circle cx="19" cy="12" r="1" />
  </Icon>
);
export const SendIcon = () => (
  <Icon>
    <path d="M12 19V5M5 12l7-7 7 7" />
  </Icon>
);
export const StopIcon = () => (
  <Icon size={14}>
    <rect x="5" y="5" width="14" height="14" rx="2" fill="currentColor" />
  </Icon>
);
export const ChevronDownIcon = () => (
  <Icon size={14}>
    <path d="M6 9l6 6 6-6" />
  </Icon>
);
export const ChevronRightIcon = () => (
  <Icon size={14}>
    <path d="M9 6l6 6-6 6" />
  </Icon>
);
export const CheckIcon = () => (
  <Icon size={14}>
    <path d="M20 6L9 17l-5-5" />
  </Icon>
);
export const CrossIcon = () => (
  <Icon size={14}>
    <path d="M18 6L6 18M6 6l12 12" />
  </Icon>
);
export const EyeIcon = () => (
  <Icon size={14}>
    <path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z" />
    <circle cx="12" cy="12" r="3" />
  </Icon>
);
export const PencilIcon = () => (
  <Icon size={14}>
    <path d="M4 20h4L20 8l-4-4L4 16z" />
  </Icon>
);
export const UnlockIcon = () => (
  <Icon size={14}>
    <rect x="4" y="11" width="16" height="10" rx="2" />
    <path d="M8 11V7a4 4 0 0 1 7.7-1.5" />
  </Icon>
);
export const DashboardIcon = () => (
  <Icon size={20}>
    <path d="M4 11l8-7 8 7v8a1 1 0 0 1-1 1h-4v-6H9v6H5a1 1 0 0 1-1-1z" />
  </Icon>
);
export const PicksIcon = () => (
  <Icon size={20}>
    <path d="M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01" />
  </Icon>
);
export const PlusIcon = () => (
  <Icon size={20}>
    <path d="M12 5v14M5 12h14" />
  </Icon>
);
export const InboxIcon = () => (
  <Icon size={20}>
    <path d="M4 4h16v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z" />
    <path d="M4 12h4l2 3h4l2-3h4" />
  </Icon>
);

export const WorkIcon = () => (
  <Icon size={20}>
    <path d="M21 12a8 8 0 0 1-8 8H4l2-3.5A8 8 0 1 1 21 12z" />
  </Icon>
);
export const UsageIcon = () => (
  <Icon size={20}>
    <path d="M5 20v-7M12 20V4M19 20v-11" />
  </Icon>
);
export const ApplierIcon = () => (
  <Icon size={20}>
    <path d="M6 3h8l4 4v14H6zM9 12h6M9 16h6" />
  </Icon>
);
export const ArenaIcon = () => (
  <Icon size={20}>
    <path d="M8 4h8v5a4 4 0 0 1-8 0zM8 6H4v1a4 4 0 0 0 4 4M16 6h4v1a4 4 0 0 1-4 4M12 13v4M8 20h8" />
  </Icon>
);
export const HistoryIcon = () => (
  <Icon size={20}>
    <path d="M4 12a8 8 0 1 0 2.5-5.8M4 4v4h4M12 8v4l3 2" />
  </Icon>
);
export const AuditIcon = () => (
  <Icon size={20}>
    <path d="M12 3l7 3v5c0 5-3 8-7 10-4-2-7-5-7-10V6zM9 12l2 2 4-4" />
  </Icon>
);
export const PaperclipIcon = () => (
  <Icon size={18}>
    <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
  </Icon>
);
export const FileIcon = () => (
  <Icon size={16}>
    <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
    <path d="M14 2v6h6" />
  </Icon>
);
export const PinIcon = () => (
  <Icon size={14}>
    <path d="M12 17v5M8 3h8l-1 7 3 4H6l3-4z" />
  </Icon>
);
export const RailIcon = () => (
  <Icon>
    <rect x="3" y="4" width="18" height="16" rx="2" />
    <path d="M9 4v16" />
  </Icon>
);
export const CodeIcon = () => (
  <Icon>
    <path d="M8 7l-5 5 5 5M16 7l5 5-5 5" />
  </Icon>
);
export const IssueIcon = () => (
  <Icon>
    <circle cx="12" cy="12" r="9" />
    <circle cx="12" cy="12" r="1.5" fill="currentColor" />
  </Icon>
);
export const FolderIcon = () => (
  <Icon size={14}>
    <path d="M3 6a1 1 0 0 1 1-1h5l2 3h9a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z" />
  </Icon>
);
export const ScoutIcon = () => (
  <Icon size={20}>
    <circle cx="12" cy="12" r="9" />
    <polygon points="16 8 14 14 8 16 10 10 16 8" />
  </Icon>
);
export const SystemIcon = () => (
  <Icon size={20}>
    <path d="M4 7h16M4 17h16" />
    <circle cx="9" cy="7" r="2" fill="var(--bg)" />
    <circle cx="15" cy="17" r="2" fill="var(--bg)" />
  </Icon>
);
