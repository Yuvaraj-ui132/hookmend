/**
 * src/pages/Overview.jsx — Landing dashboard page (route "/")
 * Shows hero, pipeline diagram, stat cards, attention items, first-run checklist.
 * NEVER renders payload values.
 */
import React, { useState, useEffect, useCallback } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext.jsx';
import { apiGet } from '../api/client.js';
import { REPO_URL } from '../constants.js';
import EmptyState from '../components/shared/EmptyState.jsx';
import Skeleton from '../components/shared/Skeleton.jsx';

const CHECKLIST_KEY = 'hm_checklist_dismissed';

function readDismissed() {
  try { return localStorage.getItem(CHECKLIST_KEY) === 'true'; } catch { return false; }
}
function writeDismissed() {
  try { localStorage.setItem(CHECKLIST_KEY, 'true'); } catch { /* ignore */ }
}

// SVG pipeline diagram — 6 stages
function PipelineDiagram() {
  const stages = [
    { label: 'Receive & Verify', x: 10 },
    { label: 'Store', x: 115 },
    { label: 'Validate', x: 220 },
    { label: 'Deliver', x: 325 },
    { label: 'Quarantine on Drift', x: 430 },
    { label: 'Review & Approve', x: 535 },
  ];
  const BOX_W = 95;
  const BOX_H = 44;
  const CY = 30;
  const TOTAL_W = 640;

  return (
    <div className="pipeline-wrap">
      <svg
        viewBox={`0 0 ${TOTAL_W} 70`}
        width="100%"
        height="70"
        role="img"
        aria-label="Webhook processing pipeline: Receive and verify → Store → Validate → Deliver → Quarantine on drift → Review and approve"
        className="chart-svg"
      >
        {stages.map((s, i) => (
          <g key={i}>
            <rect
              x={s.x}
              y={CY - BOX_H / 2}
              width={BOX_W}
              height={BOX_H}
              rx="4"
              fill="var(--surface-2)"
              stroke="var(--border)"
              strokeWidth="1.2"
            />
            {/* Arrow to next */}
            {i < stages.length - 1 && (
              <>
                <line
                  x1={s.x + BOX_W}
                  y1={CY}
                  x2={stages[i + 1].x - 2}
                  y2={CY}
                  stroke="var(--accent)"
                  strokeWidth="1.2"
                />
                <polygon
                  points={`${stages[i + 1].x - 2},${CY - 4} ${stages[i + 1].x + 5},${CY} ${stages[i + 1].x - 2},${CY + 4}`}
                  fill="var(--accent)"
                />
              </>
            )}
            <text
              x={s.x + BOX_W / 2}
              y={CY + 1}
              textAnchor="middle"
              fontSize="8.5"
              fill="var(--text)"
              fontFamily="system-ui, sans-serif"
              dominantBaseline="middle"
            >
              {s.label.split(' ').map((word, wi) => (
                <tspan key={wi} x={s.x + BOX_W / 2} dy={wi === 0 ? (s.label.includes(' ') ? '-5' : '0') : '11'}>
                  {word}
                </tspan>
              ))}
            </text>
          </g>
        ))}
      </svg>
    </div>
  );
}

function CheckIcon() {
  return (
    <svg viewBox="0 0 16 16" width="18" height="18" aria-hidden="true" fill="none" className="checklist-check">
      <circle cx="8" cy="8" r="7" fill="var(--success)" />
      <path d="M5 8.5l2 2 4-4" stroke="#fff" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function PendingIcon() {
  return (
    <svg viewBox="0 0 16 16" width="18" height="18" aria-hidden="true" fill="none" className="checklist-check">
      <circle cx="8" cy="8" r="7" stroke="var(--border)" strokeWidth="1.5" />
    </svg>
  );
}

export default function Overview() {
  const { token } = useAuth();
  const navigate = useNavigate();

  const [stats, setStats] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [hasSources, setHasSources] = useState(false);
  const [hasApprovedProposal, setHasApprovedProposal] = useState(false);
  const [checklistDismissed, setChecklistDismissed] = useState(readDismissed);

  useEffect(() => {
    document.title = 'Hookmend — Overview';
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [statsData, sourcesData, proposalsData] = await Promise.all([
        apiGet('/api/stats', token),
        apiGet('/api/sources', token).catch(() => null),
        apiGet('/api/proposals?status=approved&limit=1', token).catch(() => null),
      ]);
      setStats(statsData);

      if (sourcesData) {
        const list = Array.isArray(sourcesData) ? sourcesData : (Array.isArray(sourcesData.sources) ? sourcesData.sources : []);
        setHasSources(list.length > 0);
      }

      if (proposalsData) {
        const items = Array.isArray(proposalsData) ? proposalsData : (Array.isArray(proposalsData.items) ? proposalsData.items : []);
        setHasApprovedProposal(items.length > 0);
      }
    } catch (e) {
      setError(e.friendlyMessage || e.message);
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => { load(); }, [load]);

  const byStatus = stats?.byStatus || {};
  const totalEvents = Object.values(byStatus).reduce((s, v) => s + (Number(v) || 0), 0);
  const delivered = Number(byStatus.delivered || 0);
  const quarantined = Number(byStatus.quarantined || 0);
  const dead = Number(byStatus.dead || 0);
  const pendingProposals = Number(stats?.pendingProposals || 0);

  // Checklist items
  const checkItems = [
    { label: 'Add a webhook source', done: hasSources, link: '/sources' },
    { label: 'Send a test event', done: totalEvents > 0, link: '/simulator' },
    { label: 'See drift detected', done: quarantined > 0, link: '/quarantine' },
    { label: 'Approve a schema fix', done: hasApprovedProposal, link: '/proposals' },
  ];
  const allDone = checkItems.every((c) => c.done);

  // Attention items
  const attentionItems = [
    pendingProposals > 0 && {
      label: `${pendingProposals} proposal${pendingProposals > 1 ? 's' : ''} waiting for review`,
      link: '/proposals',
    },
    quarantined > 0 && {
      label: `${quarantined} event${quarantined > 1 ? 's' : ''} quarantined — schema drift detected`,
      link: '/quarantine',
    },
    dead > 0 && {
      label: `${dead} event${dead > 1 ? 's' : ''} gave up after retries`,
      link: '/status',
    },
  ].filter(Boolean);

  return (
    <div className="page page-enter">
      {/* Hero */}
      <div className="hero-section">
        <h1 className="hero-title">Hookmend</h1>
        <p className="hero-subtitle">
          Hookmend sits in front of your app, catches webhooks that change shape, and helps you fix
          the schema safely.
        </p>
        <div className="hero-actions">
          <Link to="/demo" className="btn btn-primary">Take the guided demo</Link>
          <Link to="/feed" className="btn btn-secondary">Open live feed</Link>
        </div>
      </div>

      {/* How it works */}
      <section style={{ marginBottom: '2rem' }}>
        <h2 style={{ fontSize: '1rem', fontWeight: 600, marginBottom: '0.75rem' }}>How it works</h2>
        <PipelineDiagram />
      </section>

      {/* Error */}
      {error && <div className="alert alert-danger" role="alert">{error}</div>}

      {/* Stat cards */}
      {loading ? (
        <Skeleton lines={4} />
      ) : (
        <div className="stat-grid" style={{ marginBottom: '2rem' }}>
          <div className="stat-card">
            <div className="stat-card-label">Events today</div>
            <div className="stat-card-value">{totalEvents}</div>
            <div className="stat-card-caption">Total through the pipeline</div>
          </div>
          <div className="stat-card">
            <div className="stat-card-label">Delivered</div>
            <div className="stat-card-value" style={{ color: 'var(--success)' }}>{delivered}</div>
            <div className="stat-card-caption">Reached your app successfully</div>
          </div>
          <div className="stat-card">
            <div className="stat-card-label">Quarantined</div>
            <div className="stat-card-value" style={{ color: 'var(--warning)' }}>{quarantined}</div>
            <div className="stat-card-caption">Waiting for schema review</div>
          </div>
          <div className="stat-card">
            <div className="stat-card-label">Pending proposals</div>
            <div className="stat-card-value" style={{ color: 'var(--accent)' }}>{pendingProposals}</div>
            <div className="stat-card-caption">Schema fixes to approve</div>
          </div>
        </div>
      )}

      {/* What needs attention */}
      <section style={{ marginBottom: '2rem' }}>
        <h2 style={{ fontSize: '1rem', fontWeight: 600, marginBottom: '0.75rem' }}>What needs your attention</h2>
        {attentionItems.length === 0 ? (
          <EmptyState
            title="All clear!"
            body="No pending proposals, quarantined events, or dead-letter events."
          />
        ) : (
          <div className="attention-list">
            {attentionItems.map((item, i) => (
              <Link key={i} to={item.link} className="attention-item">
                <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="var(--warning)">
                  <polygon points="8,2 15,14 1,14" />
                  <line x1="8" y1="7" x2="8" y2="10" stroke="#fff" strokeWidth="1.2" strokeLinecap="round" />
                  <circle cx="8" cy="12" r="0.6" fill="#fff" />
                </svg>
                {item.label}
                <span style={{ marginLeft: 'auto', color: 'var(--accent)', fontSize: '0.75rem' }}>→</span>
              </Link>
            ))}
          </div>
        )}
      </section>

      {/* First-run checklist */}
      {!checklistDismissed && (
        <section style={{ marginBottom: '2rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.75rem' }}>
            <h2 style={{ fontSize: '1rem', fontWeight: 600 }}>Setup guide</h2>
            {allDone && (
              <button
                className="btn btn-ghost"
                style={{ fontSize: '0.75rem' }}
                onClick={() => { setChecklistDismissed(true); writeDismissed(); }}
              >
                Hide
              </button>
            )}
          </div>
          <div className="checklist">
            {checkItems.map((item, i) => (
              <div key={i} className={`checklist-item${item.done ? ' done' : ''}`}>
                {item.done ? <CheckIcon /> : <PendingIcon />}
                <span style={{ flex: 1 }}>{item.label}</span>
                {!item.done && (
                  <Link to={item.link} style={{ fontSize: '0.75rem', color: 'var(--accent)' }}>
                    Go →
                  </Link>
                )}
              </div>
            ))}
          </div>
        </section>
      )}

      {checklistDismissed && (
        <button
          className="btn btn-ghost"
          style={{ fontSize: '0.75rem', marginBottom: '2rem' }}
          onClick={() => { setChecklistDismissed(false); try { localStorage.removeItem(CHECKLIST_KEY); } catch { /* ignore */ } }}
        >
          Show setup guide again
        </button>
      )}

      {/* Footer note */}
      <p style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginTop: '1rem' }}>
        Reference implementation — not for real payment data.{' '}
        <a href={REPO_URL} target="_blank" rel="noopener noreferrer">View README</a>
      </p>
    </div>
  );
}
