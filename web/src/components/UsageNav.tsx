import { NavLink } from "react-router-dom";

/** The pages under Usage. Four short labels, so all of them fit on a phone. */
const PAGES = [
  ["/usage", "Cost"],
  ["/usage/limits", "Limits"],
  ["/usage/devices", "Devices"],
  ["/evaluations", "Evaluations"],
] as const;

export function UsageNav() {
  return (
    <nav className="page-tabs page-tabs--system" aria-label="Usage pages">
      {PAGES.map(([to, label]) => (
        <NavLink key={to} to={to} end className="page-tab">
          {label}
        </NavLink>
      ))}
    </nav>
  );
}
