/**
 * Contextual sidebar for System: Cost, Limits, Devices, Evaluations, History, Activity, Audit,
 * and Theme — one calm home for account & host telemetry instead of scattering across nav & More.
 */
import type { ReactNode } from "react";
import { NavLink } from "react-router-dom";
import { SYSTEM_PAGES } from "./app-model.js";

export function SystemSidebar({ themeSwitch }: { themeSwitch: ReactNode }) {
  return (
    <aside className="app-sidebar" aria-label="System">
      <div className="sidebar-head">
        <strong className="sidebar-title">System</strong>
      </div>

      <nav className="sidebar-scroll" aria-label="System pages">
        <ul className="sidebar-list">
          {SYSTEM_PAGES.map((page) => (
            <li key={page.to}>
              {page.external === true ? (
                <a href={page.to} className="shell-row">
                  <span className="shell-row-title">{page.label}</span>
                </a>
              ) : (
                <NavLink to={page.to} end className="shell-row">
                  <span className="shell-row-title">{page.label}</span>
                </NavLink>
              )}
            </li>
          ))}
        </ul>
      </nav>

      <div className="sidebar-footer sidebar-theme">
        <span className="sidebar-section-label">Theme</span>
        {themeSwitch}
      </div>
    </aside>
  );
}
