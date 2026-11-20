/**
 * src/pages/Proposals.jsx — (D46)
 * List of drift proposals with inline schema diff.
 * Approve / reject actions with ConfirmDialog and Toast.
 * NEVER renders payload or headers.
 */
import React, { useState, useEffect, useCallback } from 'react';
import { useAuth } from '../context/AuthContext.jsx';
import { useSse } from '../context/SseContext.jsx';
import { apiGet, apiPost, apiPatch, asList } from '../api/client.js';
import StatusBadge from '../components/StatusBadge.jsx';
import EmptyState from '../components/shared/EmptyState.jsx';
import Skeleton from '../components/shared/Skeleton.jsx';
import ConfirmDialog from '../components/shared/ConfirmDialog.jsx';
import InfoTip from '../components/shared/InfoTip.jsx';
import { useToast } from '../components/shared/Toast.jsx';

function DiffItem({ path, change }) {
  const label = change.type === 'added' ? 'added' : change.type === 'removed' ? 'removed' : 'changed';
  return (
    <div className={`diff-item diff-${change.type}`}>
      <span className="diff-label">{label}</span>
      <code className="text-xs">{path}</code>
    </div>
  );
}

export function ProposalDrawer({ proposal, onClose, onUpdate }) {
  const { token } = useAuth();
  const { addToast, ToastContainer } = useToast();
  const [schema, setSchema] = useState(() => {
    try { return JSON.stringify(proposal.proposedSchema, null, 2); }
    catch { return '{}'; }
  });
  const [err, setErr] = useState('');
  const [saving, setSaving] = useState(false);
  const [approving, setApproving] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [msg, setMsg] = useState('');
  const [allowPartial, setAllowPartial] = useState(false);
  const [showApproveConfirm, setShowApproveConfirm] = useState(false);

  const id = proposal._id || proposal.id;

  const diffEntries = Array.isArray(proposal.diff)
    ? proposal.diff
    : typeof proposal.diff === 'object' && proposal.diff !== null
      ? Object.entries(proposal.diff).map(([path, change]) => ({ path, ...change }))
      : [];

  const hasBreakingChange = diffEntries.some((d) => d.type === 'removed');

  async function saveSchema() {
    setSaving(true); setErr('');
    try {
      const parsed = JSON.parse(schema);
      await apiPatch(`/api/proposals/${id}`, token, { proposedSchema: parsed });
      setMsg('Schema saved.');
      onUpdate();
    } catch (e) {
      setErr(e.friendlyMessage || e.message);
    } finally {
      setSaving(false);
    }
  }

  async function approve() {
    setApproving(true); setErr('');
    setShowApproveConfirm(false);
    try {
      await apiPost(`/api/proposals/${id}/approve`, token, {
        currentSchemaVersion: proposal.currentSchemaVersion || proposal.baseSchemaVersion,
        allowPartial,
      });
      addToast('Proposal approved and events queued for replay!', 'success');
      setMsg('Proposal approved!');
      onUpdate();
      onClose();
    } catch (e) {
      setErr(e.friendlyMessage || e.message);
      addToast(`Approve failed: ${e.friendlyMessage || e.message}`, 'error');
    } finally {
      setApproving(false);
    }
  }

  async function reject() {
    setRejecting(true); setErr('');
    try {
      await apiPost(`/api/proposals/${id}/reject`, token, {});
      addToast('Proposal rejected.', 'info');
      setMsg('Proposal rejected.');
      onUpdate();
      onClose();
    } catch (e) {
      setErr(e.friendlyMessage || e.message);
      addToast(`Reject failed: ${e.friendlyMessage || e.message}`, 'error');
    } finally {
      setRejecting(false);
    }
  }

  return (
    <div className="overlay" onClick={onClose} role="dialog" aria-modal="true" aria-label="Proposal details">
      <div className="drawer" onClick={(e) => e.stopPropagation()}>
        <ToastContainer />
        <div className="flex items-center justify-between mb-3">
          <h2 style={{ fontSize: '1.1rem', fontWeight: 600 }}>Proposal</h2>
          <button id="proposal-close-btn" className="btn btn-ghost" onClick={onClose} aria-label="Close">✕</button>
        </div>

        {/* Plain-language summary */}
        <div style={{ background: 'var(--surface-2)', borderRadius: 'var(--radius-sm)', padding: '0.75rem 1rem', marginBottom: '1rem', fontSize: '0.85rem' }}>
          <strong>{proposal.eventType}</strong> from source <code style={{ fontSize: '0.8rem' }}>{String(proposal.sourceId || '').slice(-8)}</code>
          {proposal.affectedEventCount != null && (
            <span style={{ marginLeft: '0.5rem', color: 'var(--accent)', fontWeight: 600 }}>
              {proposal.affectedEventCount} event{proposal.affectedEventCount > 1 ? 's' : ''} affected
            </span>
          )}
          <div style={{ marginTop: '0.25rem', color: 'var(--text-muted)', fontSize: '0.75rem' }}>
            Drift fingerprint: <code style={{ fontSize: '0.7rem' }}>{(proposal.driftFingerprint || '').slice(0, 24)}</code>
          </div>
        </div>

        {hasBreakingChange && (
          <div style={{ background: '#fee2e2', border: '1px solid #fca5a5', borderRadius: 'var(--radius-sm)', padding: '0.5rem 0.75rem', marginBottom: '0.75rem', fontSize: '0.8rem', color: '#b91c1c' }}>
            ⚠ This proposal removes a field — it may be a breaking change.
          </div>
        )}

        <div className="text-sm text-muted mb-2">
          <strong>Status:</strong> <StatusBadge status={proposal.status} />
        </div>

        {diffEntries.length > 0 && (
          <div className="mb-3">
            <div className="form-label mb-2">Schema diff</div>
            <div className="diff-tree">
              {diffEntries.map((d, i) => (
                <DiffItem key={i} path={d.path || d.field || '?'} change={d} />
              ))}
            </div>
          </div>
        )}

        <div className="form-group">
          <label className="form-label" htmlFor="proposal-schema-editor">
            Proposed schema{' '}
            <InfoTip label="?" tip="The JSON Schema that will be used to validate future events of this type." />
          </label>
          <textarea
            id="proposal-schema-editor"
            className="form-textarea font-mono text-xs"
            rows={12}
            value={schema}
            onChange={(e) => setSchema(e.target.value)}
            disabled={proposal.status !== 'pending_review'}
          />
        </div>

        {proposal.status === 'pending_review' && (
          <>
            <div className="form-group" style={{ flexDirection: 'row', alignItems: 'center', gap: '.5rem' }}>
              <input
                type="checkbox"
                id="allow-partial"
                checked={allowPartial}
                onChange={(e) => setAllowPartial(e.target.checked)}
              />
              <label htmlFor="allow-partial" className="form-label" style={{ marginBottom: 0 }}>
                Allow partial replay failures
              </label>
            </div>

            <div className="flex gap-2">
              <button id="save-schema-btn" className="btn btn-secondary" disabled={saving} onClick={saveSchema}>
                {saving ? 'Saving…' : 'Save schema'}
              </button>
              <button id="approve-btn" className="btn btn-primary" disabled={approving} onClick={() => setShowApproveConfirm(true)}>
                {approving ? 'Approving…' : 'Approve'}
              </button>
              <button id="reject-btn" className="btn btn-danger" disabled={rejecting} onClick={reject}>
                {rejecting ? 'Rejecting…' : 'Reject'}
              </button>
            </div>
          </>
        )}

        {showApproveConfirm && (
          <ConfirmDialog
            title="Approve this schema proposal?"
            body={`This will update the schema for "${proposal.eventType}" and replay ${proposal.affectedEventCount ?? 'all matching'} quarantined events. This action cannot be undone.`}
            confirmLabel="Approve"
            onConfirm={approve}
            onCancel={() => setShowApproveConfirm(false)}
          />
        )}

        {err && <p className="form-error mt-2" role="alert">{err}</p>}
        {msg && <p className="text-muted text-sm mt-2" role="status">{msg}</p>}
      </div>
    </div>
  );
}

export default function Proposals() {
  const { token } = useAuth();
  const { lastEvent, addRefetchCallback } = useSse();
  const [proposals, setProposals] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState(null);
  const [filterStatus, setFilterStatus] = useState('');

  useEffect(() => { document.title = 'Hookmend — Proposals'; }, []);

  const fetchProposals = useCallback(async () => {
    setLoading(true); setError('');
    try {
      const data = await apiGet('/api/proposals', token);
      setProposals(asList(data, 'items', '/api/proposals'));
    } catch (e) {
      setError(e.friendlyMessage || e.message);
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    fetchProposals();
    return addRefetchCallback(fetchProposals);
  }, [fetchProposals, addRefetchCallback]);

  useEffect(() => {
    if (!lastEvent) return;
    if (['proposal.created','proposal.approved','proposal.rejected','proposal.edited'].includes(lastEvent.event)) {
      fetchProposals();
    }
  }, [lastEvent, fetchProposals]);

  const visible = proposals.filter((p) => !filterStatus || p.status === filterStatus);

  const FRIENDLY_STATUSES = {
    pending_review: 'Pending review',
    approved: 'Approved',
    rejected: 'Rejected',
  };

  return (
    <section aria-label="Drift proposals" className="page-enter">
      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', marginBottom: '0.5rem' }}>
        <div>
          <h1 className="page-title">Proposals</h1>
          <p className="page-subtitle">
            Schema repair proposals generated from quarantined events.{' '}
            <InfoTip label="What is a proposal?" tip="When drift is detected, Hookmend generates a proposed schema update. You review and approve (or reject) it here." />
          </p>
        </div>
        <button id="proposals-refresh-btn" className="btn btn-ghost" onClick={fetchProposals}>↺ Refresh</button>
      </div>

      <div className="filters">
        <select
          id="proposals-filter"
          className="filter-select"
          value={filterStatus}
          onChange={(e) => setFilterStatus(e.target.value)}
          aria-label="Filter by status"
        >
          <option value="">All statuses</option>
          {Object.entries(FRIENDLY_STATUSES).map(([v, label]) => (
            <option key={v} value={v}>{label}</option>
          ))}
        </select>
      </div>

      {loading && <Skeleton lines={4} />}
      {error && <div className="state-box error" role="alert">{error}</div>}

      {!loading && !error && (
        visible.length === 0 ? (
          <EmptyState title="No proposals" body="No drift proposals found. When a schema drift is detected, a proposal appears here." />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Event type</th>
                  <th>Source</th>
                  <th>Status</th>
                  <th>AI used</th>
                  <th>Drift fp</th>
                  <th>Affected</th>
                </tr>
              </thead>
              <tbody>
                {visible.map((p) => {
                  const id = p._id || p.id;
                  return (
                    <tr
                      key={id}
                      style={{ cursor: 'pointer' }}
                      id={`proposal-row-${id}`}
                      onClick={() => setSelected(p)}
                    >
                      <td className="text-sm font-mono">{p.eventType}</td>
                      <td className="text-sm text-muted">{String(p.sourceId || '').slice(-8)}</td>
                      <td><StatusBadge status={p.status} /></td>
                      <td className="text-xs">{p.aiUsed ? '✓' : '—'}</td>
                      <td className="text-xs font-mono text-muted">{(p.driftFingerprint || '').slice(0, 12)}</td>
                      <td className="text-xs" style={{ fontWeight: p.affectedEventCount > 0 ? 600 : 400, color: p.affectedEventCount > 0 ? 'var(--accent)' : undefined }}>
                        {p.affectedEventCount ?? '—'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )
      )}

      {selected && (
        <ProposalDrawer
          proposal={selected}
          onClose={() => setSelected(null)}
          onUpdate={fetchProposals}
        />
      )}
    </section>
  );
}
