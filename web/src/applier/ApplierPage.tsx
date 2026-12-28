import type { ReactNode } from "react";
import { Navigate, NavLink, Route, Routes, useLocation, useParams } from "react-router-dom";
import type { AuthProps } from "./data.js";
import { ProfilePage } from "./ProfilePage.js";
import { RolePage } from "./RolePage.js";
import { TrackerPage } from "./TrackerPage.js";
import "../styles/applier.css";

function RoleRoute(props: AuthProps) {
  const { id } = useParams();
  return id === undefined ? null : <RolePage key={id} id={id} {...props} />;
}

export function ApplierPage(props: AuthProps): ReactNode {
  const onRole = /^\/applier\/(?:roles|applications)\//.test(useLocation().pathname);
  return (
    <div className="applier-page">
      {onRole ? null : (
        <>
          <h1 className="page-title">Applier</h1>
          <nav className="page-tabs" aria-label="Applier">
            <NavLink to="/applier" end className="page-tab">
              Roles
            </NavLink>
            <NavLink to="/applier/profile" className="page-tab">
              My profile
            </NavLink>
          </nav>
        </>
      )}
      <Routes>
        <Route index element={<TrackerPage {...props} />} />
        <Route path="profile" element={<ProfilePage {...props} />} />
        <Route path="roles/:id" element={<RoleRoute {...props} />} />
        {/* Addresses from before the tracker. */}
        <Route path="applications/:id" element={<RoleRoute {...props} />} />
        <Route path="context" element={<Navigate to="/applier/profile" replace />} />
        <Route path="*" element={<p>Page not found.</p>} />
      </Routes>
    </div>
  );
}
