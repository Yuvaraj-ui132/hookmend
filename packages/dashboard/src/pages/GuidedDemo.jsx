/**
 * src/pages/GuidedDemo.jsx — 4-step interactive walkthrough (route "/demo")
 * NEVER renders payload values. Uses POST /api/simulate and admin endpoints only.
 */
import React, { useState, useEffect, useCallback } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../context/AuthContext.jsx';
import { apiGet, apiPost, apiPatch } from '../api/client.js';
import StatusBadge from '../components/StatusBadge.jsx';
import ConfirmDialog from '../components/shared/ConfirmDialog.jsx';
import EmptyState from '../components/shared/EmptyState.jsx';

const STEPS = [
  {
    num: 1,
    title: 'Send a valid webhook',
    desc: "We'll dispatch a synthetic payment event through Hookmend's ingest pipeline. The event will be verified, validated against the registered schema, and delivered to your downstream endpoint.",
  },
  {
    num: 2,
    title: 'Trigger schema drift',
    desc: "Now we'll send a mutated event — one that doesn't match the registered schema. Hookmend will detect the drift, quarantine the event, and generate a repair proposal automatically.",
  },
  {
    num: 3,
    title: 'Review the quarantine',
    desc: "The drifted event lands in quarantine. You can see which field changed and how many events are affected. Hookmend groups drift by fingerprint so one approval fixes all matching events.",
  },
  {
    num: 4,
    title: 'Approve the fix',
    desc: "Once you approve the schema proposal, Hookmend replays all quarantined events matching that drift fingerprint against the updated schema. Approved fixes are audited and cannot be reversed.",
  },
];

export default function GuidedDemo() {
  const { token } = useAuth();
  const [step, setStep] = useState(0);
  const [sources, setSources] = useState([]);
  const [sourceId, setSourceId] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [simResult, setSimResult] = useState(null);
  const [driftResult, setDriftResult] = useState(null);
  const [quarantineItems, setQuarantineItems] = useState([]);
  const [proposal, setProposal] = useState(null);
  const [showConfirm, setShowConfirm] = useState(false);
  const [approving, setApproving] = useState(false);
  const [approveMsg, setApproveMsg] = useState('');
  const [simulatorDisabled, setSimulatorDisabled] = useState(false);

  useEffect(() => {
    document.title = 'Hookmend — Guided Demo';
  }, []);

  // Load sources on mount (prefer sim-payments for simulator allow-list)
  useEffect(() => {
    apiGet('/api/sources', token)
      .then((data) => {
        const list = Array.isArray(data) ? data : (Array.isArray(data?.sources) ? data.sources : []);
        setSources(list);
        if (list.length > 0) {
          const preferred = list.find((s) => s.slug === 'sim-payments') || list[0];
          setSourceId(preferred._id || preferred.id);
        }
      })
      .catch(() => {});
  }, [token]);

  async function runSimulate(drift) {
    setLoading(true);
    setError('');
    const src = sources.find((s) => (s._id || s.id) === sourceId);
    try {
      const res = await apiPost('/api/simulate', token, {
        sourceSlug: src?.slug || 'sim-payments',
        drift,
        count: 1,
        duplicates: 0,
      });
      return res;
    } catch (e) {
      if (e.message?.includes('404') || e.friendlyMessage?.includes('404')) {
        setSimulatorDisabled(true);
        setError('Simulator API not enabled — set ENABLE_SIMULATOR_API=true in .env and restart the API.');
      } else {
        setError(e.friendlyMessage || e.message);
      }
      return null;
    } finally {
      setLoading(false);
    }
  }

  function formatSimulateSummary(res, drift) {
    const sent = res?.sent ?? 0;
    const accepted = res?.accepted ?? 0;
    const deduplicated = res?.deduplicated ?? 0;
    const statuses = res?.statuses || {};
    const statusText = Object.entries(statuses)
      .map(([code, n]) => `HTTP ${code} × ${n}`)
      .join(', ');
    return {
      sent,
      accepted,
      deduplicated,
      statuses,
      drift,
      statusText: statusText || (accepted > 0 ? 'HTTP 200' : 'no response'),
      status: accepted > 0 ? 'received' : 'failed',
    };
  }

  async function step1() {
    const res = await runSimulate('none');
    if (res) {
      setSimResult(formatSimulateSummary(res, 'none'));
      setStep(1);
    }
  }

  async function step2() {
    const res = await runSimulate('add_currency');
    if (res) {
      setDriftResult(formatSimulateSummary(res, 'add_currency'));
      // Fetch quarantine list
      try {
        const qData = await apiGet('/api/quarantine?limit=10', token);
        const list = Array.isArray(qData) ? qData : (Array.isArray(qData?.items) ? qData.items : []);
        setQuarantineItems(list.slice(0, 5));
      } catch { /* ignore */ }
      setStep(2);
    }
  }

  async function step3() {
    setLoading(true);
    setError('');
    try {
      const pData = await apiGet('/api/proposals?status=pending_review&limit=5', token);
      const items = Array.isArray(pData) ? pData : (Array.isArray(pData?.items) ? pData.items : []);
      setProposal(items[0] || null);
    } catch (e) {
      setError(e.friendlyMessage || e.message);
    } finally {
      setLoading(false);
    }
    setStep(3);
  }

  async function doApprove() {
    if (!proposal) return;
    setApproving(true);
    setShowConfirm(false);
    setError('');
    const id = proposal._id || proposal.id;
    try {
      await apiPost(`/api/proposals/${id}/approve`, token, {
        currentSchemaVersion: proposal.baseSchemaVersion || proposal.currentSchemaVersion || 1,
        allowPartial: false,
      });
      setApproveMsg('Proposal approved! Quarantined events are being replayed.');
      setProposal((p) => p ? { ...p, status: 'approved' } : p);
    } catch (e) {
      setError(e.friendlyMessage || e.message);
    } finally {
      setApproving(false);
    }
  }

  function reset() {
    setStep(0);
    setSimResult(null);
    setDriftResult(null);
    setQuarantineItems([]);
    setProposal(null);
    setApproveMsg('');
    setError('');
    setSimulatorDisabled(false);
  }

  const currentStep = STEPS[step];

  return (
    <div className="page page-enter">
      <h1 className="page-title">Guided Demo</h1>
      <p className="page-subtitle">
        A 4-step walkthrough of Hookmend's schema drift detection and repair cycle.
      </p>

      {simulatorDisabled && (
        <div className="demo-card" style={{ borderLeft: '3px solid var(--warning)' }}>
          <strong>Simulator API not enabled</strong>
          <p style={{ marginTop: '0.5rem', fontSize: '0.875rem', color: 'var(--text-muted)' }}>
            Set <code>ENABLE_SIMULATOR_API=true</code> in <code>.env</code> and restart the API server to use this demo.
          </p>
        </div>
      )}

      {/* Step indicator */}
      <div className="demo-step-indicator">
        {STEPS.map((s, i) => (
          <div
            key={s.num}
            className={`demo-step-dot${i < step ? ' done' : i === step ? ' active' : ''}`}
            title={`Step ${s.num}: ${s.title}`}
          />
        ))}
      </div>
      <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginBottom: '1rem' }}>
        Step {step + 1} of {STEPS.length}: <strong>{currentStep.title}</strong>
      </div>

      {error && <div className="alert alert-danger" role="alert">{error}</div>}

      {/* Step 1 — Send valid event */}
      {step === 0 && (
        <div className="demo-card">
          <div className="demo-step-title">{STEPS[0].title}</div>
          <p className="demo-step-desc">{STEPS[0].desc}</p>
          {sources.length === 0 ? (
            <EmptyState
              title="No sources available"
              body="Register a webhook source first, then come back to try the demo."
              action={{ label: 'Go to Sources', onClick: () => {} }}
            />
          ) : (
            <div>
              <label className="form-label" htmlFor="demo-source-select">Webhook source</label>
              <select
                id="demo-source-select"
                className="form-input"
                value={sourceId}
                onChange={(e) => setSourceId(e.target.value)}
                style={{ marginBottom: '1rem', maxWidth: '300px' }}
              >
                {sources.map((s) => (
                  <option key={s._id || s.id} value={s._id || s.id}>
                    {s.slug} ({s.adapter})
                  </option>
                ))}
              </select>
              <div>
                <button className="btn btn-primary" onClick={step1} disabled={loading || !sourceId}>
                  {loading ? 'Sending…' : 'Send valid event →'}
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Step 2 — Trigger drift */}
      {step === 1 && (
        <div className="demo-card">
          {simResult && (
            <div style={{ marginBottom: '1rem', padding: '0.65rem 1rem', background: 'var(--surface-2)', borderRadius: 'var(--radius-sm)' }}>
              <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>Ingest summary: </span>
              <code style={{ fontSize: '0.75rem' }}>
                {simResult.accepted}/{simResult.sent} accepted ({simResult.statusText})
              </code>
              {' '}
              <StatusBadge status={simResult.status} />
            </div>
          )}
          <div className="demo-step-title">{STEPS[1].title}</div>
          <p className="demo-step-desc">{STEPS[1].desc}</p>
          <button className="btn btn-primary" onClick={step2} disabled={loading}>
            {loading ? 'Sending…' : 'Send drifted event →'}
          </button>
        </div>
      )}

      {/* Step 3 — Quarantine review */}
      {step === 2 && (
        <div className="demo-card">
          {driftResult && (
            <div style={{ marginBottom: '1rem', padding: '0.65rem 1rem', background: 'var(--surface-2)', borderRadius: 'var(--radius-sm)' }}>
              <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>Drift summary ({driftResult.drift}): </span>
              <code style={{ fontSize: '0.75rem' }}>
                {driftResult.accepted}/{driftResult.sent} accepted ({driftResult.statusText})
              </code>
              {' '}
              <StatusBadge status={driftResult.status} />
            </div>
          )}
          <div className="demo-step-title">{STEPS[2].title}</div>
          <p className="demo-step-desc">{STEPS[2].desc}</p>
          {quarantineItems.length > 0 && (
            <div style={{ margin: '0.75rem 0' }}>
              <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginBottom: '0.5rem' }}>
                Quarantined groups ({quarantineItems.length}):
              </div>
              {quarantineItems.map((q, i) => (
                <div key={i} style={{ padding: '0.5rem 0.75rem', background: 'var(--surface-2)', borderRadius: 'var(--radius-sm)', marginBottom: '0.35rem', fontSize: '0.8rem' }}>
                  <code>{q.eventType || '—'}</code>
                  {' · '}
                  <span style={{ color: 'var(--text-muted)' }}>{q.count || 1} event{(q.count || 1) > 1 ? 's' : ''}</span>
                  {' · '}
                  <code style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>{(q.driftFingerprint || '').slice(0, 16)}</code>
                </div>
              ))}
            </div>
          )}
          <button className="btn btn-primary" onClick={step3} disabled={loading}>
            {loading ? 'Loading…' : 'Review proposal →'}
          </button>
        </div>
      )}

      {/* Step 4 — Approve */}
      {step === 3 && (
        <div className="demo-card">
          <div className="demo-step-title">{STEPS[3].title}</div>
          <p className="demo-step-desc">{STEPS[3].desc}</p>

          {approveMsg && (
            <div className="alert alert-success" role="status" style={{ marginBottom: '1rem' }}>
              {approveMsg}
            </div>
          )}

          {proposal ? (
            <div style={{ marginBottom: '1rem' }}>
              <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)', marginBottom: '0.5rem' }}>Pending proposal:</div>
              <div style={{ padding: '0.65rem 1rem', background: 'var(--surface-2)', borderRadius: 'var(--radius-sm)', fontSize: '0.85rem' }}>
                <code>{proposal.eventType}</code>
                {' · '}
                <StatusBadge status={proposal.status} />
                {proposal.affectedEventCount != null && (
                  <span style={{ marginLeft: '0.5rem', fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                    {proposal.affectedEventCount} affected event{proposal.affectedEventCount > 1 ? 's' : ''}
                  </span>
                )}
                {proposal.diff && (
                  <div style={{ marginTop: '0.5rem' }}>
                    {(Array.isArray(proposal.diff) ? proposal.diff : Object.entries(proposal.diff).map(([path, change]) => ({ path, ...change }))).map((d, i) => (
                      <div key={i} style={{ fontSize: '0.75rem' }}>
                        <span style={{ fontWeight: 600 }}>{d.type || 'changed'}</span>{' '}
                        <code>{d.path || d.field || '?'}</code>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          ) : (
            <p style={{ color: 'var(--text-muted)', fontSize: '0.875rem', marginBottom: '1rem' }}>
              No pending proposals found — the event may still be processing, or the simulator may not be enabled.{' '}
              <Link to="/proposals">View proposals →</Link>
            </p>
          )}

          {proposal?.status === 'pending_review' && !approveMsg && (
            <button
              className="btn btn-primary"
              onClick={() => setShowConfirm(true)}
              disabled={approving}
            >
              {approving ? 'Approving…' : 'Approve schema fix'}
            </button>
          )}

          {showConfirm && (
            <ConfirmDialog
              title="Approve schema proposal?"
              body="This will update the schema and replay all matching quarantined events. This action cannot be undone."
              confirmLabel="Approve"
              onConfirm={doApprove}
              onCancel={() => setShowConfirm(false)}
            />
          )}
        </div>
      )}

      {/* Navigation */}
      <div style={{ display: 'flex', gap: '0.75rem', marginTop: '1.5rem' }}>
        {step > 0 && (
          <button className="btn btn-ghost" onClick={() => setStep((s) => s - 1)}>
            ← Back
          </button>
        )}
        <button className="btn btn-ghost" onClick={reset}>
          Reset demo
        </button>
      </div>
    </div>
  );
}
