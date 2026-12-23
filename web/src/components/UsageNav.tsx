import { NavLink } from "react-router-dom";

/** The pages under Usage. */
const PAGES = [
  ["/usage", "Usage & cost"],
  ["/usage/limits", "Subscription limits"],
  ["/usage/devices", "Devices"],
  ["/evaluations", "Evaluations"],
] as const;

export function UsageNav() {
  return (
    <nav className="page-tabs" aria-label="Usage pages">
      {PAGES.map(([to, label]) => (
        <NavLink key={to} to={to} end className="page-tab">
          {label}
        </NavLink>
      ))}
    </nav>
  );
}
