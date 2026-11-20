/**
 * src/components/Layout.jsx — App shell with sidebar grouped nav, theme toggle, SSE indicator.
 * Keeps all nav text labels intact for existing tests.
 */
import React from 'react';
import { NavLink, Outlet, useLocation } from 'react-router-dom';
import { useSse } from '../context/SseContext.jsx';
import { useAuth } from '../context/AuthContext.jsx';
import ErrorBoundary from './ErrorBoundary.jsx';
import ThemeToggle from './shared/ThemeToggle.jsx';

// Inline SVG icons — original designs, no emoji
const Icons = {
  overview: (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="currentColor">
      <rect x="1" y="1" width="6" height="6" rx="1" />
      <rect x="9" y="1" width="6" height="6" rx="1" />
      <rect x="1" y="9" width="6" height="6" rx="1" />
      <rect x="9" y="9" width="6" height="6" rx="1" />
    </svg>
  ),
  feed: (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="currentColor">
      <circle cx="4" cy="12" r="1.5" />
      <path d="M2 10a4 4 0 0 1 4 4" stroke="currentColor" strokeWidth="1.2" fill="none" strokeLinecap="round" />
      <path d="M2 7a7 7 0 0 1 7 7" stroke="currentColor" strokeWidth="1.2" fill="none" strokeLinecap="round" />
      <path d="M2 4a10 10 0 0 1 10 10" stroke="currentColor" strokeWidth="1.2" fill="none" strokeLinecap="round" />
    </svg>
  ),
  status: (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="currentColor">
      <rect x="1" y="9" width="3" height="6" rx="1" />
      <rect x="6" y="6" width="3" height="9" rx="1" />
      <rect x="11" y="2" width="3" height="13" rx="1" />
    </svg>
  ),
  quarantine: (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="currentColor">
      <path d="M8 1L14 4v4c0 3.5-2.5 6.5-6 7.5C2.5 14.5 0 11.5 0 8V4z" stroke="currentColor" strokeWidth="1.2" fill="none" />
      <line x1="8" y1="5" x2="8" y2="8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      <circle cx="8" cy="10.5" r="0.75" />
    </svg>
  ),
  proposals: (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="currentColor">
      <rect x="2" y="2" width="12" height="12" rx="2" stroke="currentColor" strokeWidth="1.2" fill="none" />
      <line x1="5" y1="6" x2="11" y2="6" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
      <line x1="5" y1="9" x2="9" y2="9" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
    </svg>
  ),
  sources: (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="currentColor">
      <circle cx="4" cy="8" r="2.5" stroke="currentColor" strokeWidth="1.2" fill="none" />
      <circle cx="12" cy="8" r="2.5" stroke="currentColor" strokeWidth="1.2" fill="none" />
      <line x1="6.5" y1="8" x2="9.5" y2="8" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
    </svg>
  ),
  schemas: (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="currentColor">
      <rect x="1" y="3" width="14" height="10" rx="2" stroke="currentColor" strokeWidth="1.2" fill="none" />
      <line x1="4" y1="6" x2="12" y2="6" stroke="currentColor" strokeWidth="1" strokeLinecap="round" />
      <line x1="4" y1="8.5" x2="10" y2="8.5" stroke="currentColor" strokeWidth="1" strokeLinecap="round" />
      <line x1="4" y1="11" x2="8" y2="11" stroke="currentColor" strokeWidth="1" strokeLinecap="round" />
    </svg>
  ),
  simulator: (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="currentColor">
      <polygon points="3,2 13,8 3,14" />
    </svg>
  ),
  demo: (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="currentColor">
      <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.2" fill="none" />
      <text x="8" y="12" textAnchor="middle" fontSize="8" fontWeight="bold">?</text>
    </svg>
  ),
};

const NAV_GROUPS = [
  {
    label: 'Monitor',
    items: [
      { to: '/',       label: 'Live Feed',  icon: Icons.feed,     end: true },
      { to: '/feed',   label: 'Live Feed',  icon: Icons.feed,     hidden: true },
      { to: '/status', label: 'Status',     icon: Icons.status },
    ],
  },
  {
    label: 'Review',
    items: [
      { to: '/quarantine', label: 'Quarantine', icon: Icons.quarantine },
      { to: '/proposals',  label: 'Proposals',  icon: Icons.proposals },
    ],
  },
  {
    label: 'Configure',
    items: [
      { to: '/sources', label: 'Sources', icon: Icons.sources },
      { to: '/schemas', label: 'Schemas', icon: Icons.schemas },
    ],
  },
  {
    label: 'Try it',
    items: [
      { to: '/simulator', label: 'Simulator',    icon: Icons.simulator },
      { to: '/demo',      label: 'Guided Demo',  icon: Icons.demo },
    ],
  },
];

// Flat list for page name detection (keeps existing behavior)
const NAV_ITEMS = [
  { to: '/',           label: 'Live Feed' },
  { to: '/feed',       label: 'Live Feed' },
  { to: '/quarantine', label: 'Quarantine' },
  { to: '/proposals',  label: 'Proposals' },
  { to: '/schemas',    label: 'Schemas' },
  { to: '/sources',    label: 'Sources' },
  { to: '/status',     label: 'Status' },
  { to: '/simulator',  label: 'Simulator' },
  { to: '/demo',       label: 'Guided Demo' },
];

export default function Layout() {
  const { sseStatus } = useSse();
  const { logout } = useAuth();
  const location = useLocation();

  const currentItem = NAV_ITEMS.find((item) =>
    item.to === '/'
      ? location.pathname === '/'
      : location.pathname.startsWith(item.to)
  );
  const pageName = currentItem ? currentItem.label : 'Page';

  const dotClass = `sse-dot ${
    sseStatus === 'live' ? 'live' :
    sseStatus === 'unavailable' ? 'unavailable' :
    'reconnecting'
  }`;

  const statusLabel =
    sseStatus === 'live' ? 'Live' :
    sseStatus === 'unavailable' ? 'Unavailable' :
    'Connecting…';

  const statusTip =
    sseStatus === 'live' ? 'Server-Sent Events connected — real-time updates active.' :
    sseStatus === 'unavailable' ? 'SSE unavailable — events will not auto-refresh.' :
    'Reconnecting to live event stream…';

  return (
    <div className="app-shell">
      <nav className="sidebar" aria-label="Main navigation">
        <div className="sidebar-logo">
          Hookmend<br /><span>Dashboard</span>
        </div>

        <div className="sidebar-nav-wrap">
          {NAV_GROUPS.map((group) => (
            <div key={group.label} className="nav-group">
              <span className="nav-group-label">{group.label}</span>
              <ul className="sidebar-nav" style={{ listStyle: 'none', padding: 0, margin: 0 }}>
                {group.items
                  .filter((item) => !item.hidden)
                  .map(({ to, label, icon, end }) => (
                    <li key={to}>
                      <NavLink
                        to={to}
                        end={end || to === '/'}
                        className={({ isActive }) => `nav-link${isActive ? ' active' : ''}`}
                      >
                        {icon}
                        <span>{label}</span>
                      </NavLink>
                    </li>
                  ))}
              </ul>
            </div>
          ))}
        </div>

        <div className="sse-indicator">
          <div className={dotClass} aria-hidden="true" />
          <span
            className="text-xs text-muted"
            title={statusTip}
          >
            {statusLabel}
          </span>
          <ThemeToggle />
          <button
            id="logout-btn"
            className="btn btn-ghost text-xs"
            onClick={logout}
            style={{ marginLeft: 'auto', padding: '.2rem .5rem' }}
          >
            Sign out
          </button>
        </div>
      </nav>

      <main className="main-content" id="main">
        <ErrorBoundary key={location.pathname} pageName={pageName}>
          <Outlet />
        </ErrorBoundary>
      </main>
    </div>
  );
}
