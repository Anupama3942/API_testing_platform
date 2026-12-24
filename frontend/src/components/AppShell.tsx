import { useRef, useState } from "react";
import type { ReactNode } from "react";
import { NavLink, useLocation } from "react-router";
import { useAuth } from "../auth/auth-context";
import Brand from "./Brand";
import Icon from "./Icon";
import NotificationBell from "./NotificationBell";

export default function AppShell({ children, name }: { children: ReactNode; name: string }) {
  const { signOut } = useAuth();
  const overview = useLocation().pathname.toLowerCase() === "/dashboard";
  const [expanded, setExpanded] = useState(false);
  const menuButton = useRef<HTMLButtonElement>(null);

  function closeMenu() {
    setExpanded(false);
    menuButton.current?.focus();
  }

  return (
    <div className="app-shell">
      <a className="skip-link" href="#main-content">Skip to content</a>
      <header className="app-header">
        <div className="header-leading">
          <button className="button menu-toggle" type="button" ref={menuButton}
            aria-expanded={expanded} aria-controls="workspace-sidebar"
            aria-label={expanded ? "Close navigation" : "Open navigation"}
            onClick={() => setExpanded((open) => !open)}
            onKeyDown={(event) => { if (event.key === "Escape" && expanded) closeMenu(); }}>
            <Icon name={expanded ? "close" : "menu"} />
          </button>
          <span className="header-label">API Monitoring</span>
        </div>
        <div className="header-account">
          <NotificationBell />
          <span className="header-user">{name}</span>
          <button type="button" className="button button-secondary" onClick={signOut}>
            <Icon name="logout" /> Sign out
          </button>
        </div>
      </header>
      <aside className="sidebar" id="workspace-sidebar" data-open={expanded}
        onKeyDown={(event) => { if (event.key === "Escape" && expanded) closeMenu(); }}>
        <div className="sidebar-brand"><Brand /></div>
        <nav aria-label="Dashboard sections" className="sidebar-nav">
          <NavLink to="/dashboard" end onClick={() => setExpanded(false)}><Icon name="overview" /> Overview</NavLink>
          <NavLink to="/monitors" end onClick={() => setExpanded(false)}><Icon name="list" /> Monitors</NavLink>
          <NavLink to="/analytics" onClick={() => setExpanded(false)}><Icon name="chart" /> Analytics</NavLink>
          <NavLink to="/incidents" onClick={() => setExpanded(false)}><Icon name="alert" /> Incidents</NavLink>
          <NavLink to="/notifications" onClick={() => setExpanded(false)}><Icon name="bell" /> Notifications</NavLink>
          <NavLink to="/settings/notifications" onClick={() => setExpanded(false)}><Icon name="settings" /> Notification settings</NavLink>
          {overview && <>
            <a href="#recent-monitors" onClick={() => setExpanded(false)}><Icon name="list" /> Recent monitors</a>
            <a href="#system-health" onClick={() => setExpanded(false)}><Icon name="pulse" /> System health</a>
            <a href="#account" onClick={() => setExpanded(false)}><Icon name="user" /> Account</a>
          </>}
        </nav>
      </aside>
      <main className="dashboard-main" id="main-content" tabIndex={-1}>{children}</main>
    </div>
  );
}
