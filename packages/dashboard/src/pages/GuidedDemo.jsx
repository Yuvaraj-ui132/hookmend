/**
 * src/pages/GuidedDemo.jsx — Interactive Dummy Money Transfer Demo (route "/demo")
 * Split-screen walkthrough of Hookmend's ingest, quarantine, AI/baseline repair,
 * human approval, and redelivery pipeline.
 *
 * SECURITY: NEVER renders raw webhook payload values, headers, rawBodyHash, or secrets.
 */
import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext.jsx';
import { useSse } from '../context/SseContext.jsx';
import { apiGet, apiPost, asList } from '../api/client.js';
import StatusBadge from '../components/StatusBadge.jsx';
import ConfirmDialog from '../components/shared/ConfirmDialog.jsx';
import EmptyState from '../components/shared/EmptyState.jsx';
import CodeBlock from '../components/shared/CodeBlock.jsx';
import { useToast } from '../components/shared/Toast.jsx';

const RECIPIENTS = [
  {
    id: 'aarav',
    name: 'Aarav Sharma',
    bank: 'Verified Bank',
    drift: 'none',
    summary: 'Normal payment (passes schema & delivers immediately)',
    badge: 'Healthy',
  },
  {
    id: 'maya',
    name: 'Maya Lin',
    bank: 'Global Bank',
    drift: 'add_currency',
    summary: 'Bank added a new currency field (non-breaking drift → Quarantined)',
    badge: 'Added field',
  },
  {
    id: 'rohan',
    name: 'Rohan Mehta',
    bank: 'Legacy Bank',
    drift: 'amount_string',
    summary: 'Bank sent amount as text instead of number (type mismatch → Quarantined)',
    badge: 'Type change',
  },
  {
    id: 'priya',
    name: 'Priya Nair',
    bank: 'FastPay',
    drift: 'remove_utr',
    summary: 'Bank dropped a required reference field (breaking drift → Quarantined)',
    badge: 'Breaking drop',
  },
  {
    id: 'kabir',
    name: 'Kabir Verma',
    bank: 'Unstable Gateway',
    drift: 'all',
    summary: 'Multiple format changes at once (multi-drift → Quarantined)',
    badge: 'Multi-drift',
  },
];

const AMOUNTS = [
  { value: 500, label: '₹500' },
  { value: 1250, label: '₹1,250' },
  { value: 5000, label: '₹5,000' },
];

const EVENT_STATUS_MAP = {
  'event.received': 'received',
  'event.processing': 'processing',
  'event.delivered': 'delivered',
  'event.quarantined': 'quarantined',
  'event.failed': 'failed',
  'event.dead': 'dead',
  'event.requeue_pending': 'requeue_pending',
};

function normalizeDiffItems(proposal, schemas = []) {
  const items = [];
  const rawDiff = proposal?.diff;

  if (Array.isArray(rawDiff)) {
    for (const d of rawDiff) {
      if (!d) continue;
      const type = d.type === 'typeChanged' || d.type === 'changed'
        ? 'changed'
        : d.type === 'removed'
          ? 'removed'
          : 'added';
      items.push({
        type,
        path: d.path || d.field || '?',
        detail: d.from && d.to ? `${d.from} → ${d.to}` : d.actual && d.expected ? `${d.expected} → ${d.actual}` : '',
      });
    }
    return items;
  }

  if (rawDiff && typeof rawDiff === 'object') {
    if (Array.isArray(rawDiff.added) || Array.isArray(rawDiff.removed) || Array.isArray(rawDiff.typeChanged)) {
      for (const p of rawDiff.added || []) {
        items.push({ type: 'added', path: typeof p === 'string' ? p : p?.path || '?' });
      }
      for (const p of rawDiff.removed || []) {
        items.push({ type: 'removed', path: typeof p === 'string' ? p : p?.path || '?' });
      }
      for (const tc of rawDiff.typeChanged || []) {
        items.push({
          type: 'changed',
          path: tc?.path || '?',
          detail: tc?.expected && tc?.actual ? `${tc.expected} → ${tc.actual}` : tc?.from && tc?.to ? `${tc.from} → ${tc.to}` : '',
        });
      }
      return items;
    }

    for (const [path, change] of Object.entries(rawDiff)) {
      const t = change?.type;
      items.push({
        type: t === 'removed' ? 'removed' : t === 'added' ? 'added' : 'changed',
        path,
        detail: change?.sampleType || '',
      });
    }
    return items;
  }

  // Fallback for live proposals from worker (which store baseSchemaVersion, proposedSchema, and breakingChanges)
  const baseSchemaObj = schemas.find(
    (s) =>
      String(s.sourceId) === String(proposal?.sourceId) &&
      s.eventType === proposal?.eventType &&
      (proposal?.baseSchemaVersion == null || s.version === proposal.baseSchemaVersion)
  )?.schema;

  const baseProps = baseSchemaObj?.properties || {};
  const proposedProps = proposal?.proposedSchema?.properties || {};
  const baseReq = new Set(Array.isArray(baseSchemaObj?.required) ? baseSchemaObj.required : []);
  const proposedReq = new Set(Array.isArray(proposal?.proposedSchema?.required) ? proposal.proposedSchema.required : []);

  for (const key of Object.keys(proposedProps)) {
    if (!(key in baseProps)) {
      const t = proposedProps[key]?.type;
      items.push({
        type: 'added',
        path: `/${key}`,
        detail: Array.isArray(t) ? t.join(' | ') : t || '',
      });
    } else {
      const beforeT = Array.isArray(baseProps[key]?.type) ? baseProps[key].type.join(' | ') : baseProps[key]?.type;
      const afterT = Array.isArray(proposedProps[key]?.type) ? proposedProps[key].type.join(' | ') : proposedProps[key]?.type;
      if (beforeT && afterT && beforeT !== afterT) {
        items.push({ type: 'changed', path: `/${key}`, detail: `${beforeT} → ${afterT}` });
      }
    }
  }

  for (const key of baseReq) {
    if (!proposedReq.has(key)) {
      items.push({ type: 'removed', path: `/${key}`, detail: 'removed from required' });
    }
  }

  if (items.length === 0 && Array.isArray(proposal?.breakingChanges)) {
    for (const bc of proposal.breakingChanges) {
      items.push({
        type: bc.kind === 'required_field_removed' ? 'removed' : 'changed',
        path: bc.path || '?',
        detail: bc.kind || '',
      });
    }
  }

  return items;
}

function formatConfidence(raw) {
  if (raw == null || raw === '') return null;
  if (typeof raw === 'number') {
    const pct = raw <= 1 ? Math.round(raw * 100) : Math.round(raw);
    return `${pct}% confidence`;
  }
  return String(raw);
}

function buildFallbackRationale(proposal, diffItems) {
  if (!diffItems.length) {
    return 'A structural schema mismatch was detected against the active JSON Schema. Approve to promote the compatible candidate schema and replay stuck payments.';
  }
  const parts = diffItems.map((d) => {
    if (d.type === 'added') return `added field ${d.path}`;
    if (d.type === 'removed') return `dropped required field ${d.path}`;
    return `changed type on ${d.path}${d.detail ? ` (${d.detail})` : ''}`;
  });
  const modeLabel = proposal?.aiUsed ? 'Gemini AI' : 'Deterministic baseline';
  return `${modeLabel} synthesized a compatible Draft-07 schema covering: ${parts.join('; ')}.`;
}

export default function GuidedDemo() {
  const { token } = useAuth();
  const { lastEvent, addRefetchCallback } = useSse();
  const navigate = useNavigate();
  const { addToast, ToastContainer } = useToast();

  const [sources, setSources] = useState([]);
  const [sourcesLoaded, setSourcesLoaded] = useState(false);
  const [selectedSourceSlug, setSelectedSourceSlug] = useState('sim-payments');
  const [selectedRecipientId, setSelectedRecipientId] = useState(RECIPIENTS[1].id);
  const [selectedAmount, setSelectedAmount] = useState(AMOUNTS[1].value);

  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [simulatorDisabled, setSimulatorDisabled] = useState(false);

  const [transfers, setTransfers] = useState([]);
  const [quarantineGroups, setQuarantineGroups] = useState([]);
  const [proposals, setProposals] = useState([]);
  const [schemas, setSchemas] = useState([]);
  const [selectedProposalId, setSelectedProposalId] = useState(null);

  const [showApproveConfirm, setShowApproveConfirm] = useState(false);
  const [approving, setApproving] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [repairResult, setRepairResult] = useState(null);

  const pollTimerRef = useRef(null);

  useEffect(() => {
    document.title = 'Hookmend — Guided Demo';
  }, []);

  const syncPipelineState = useCallback(async () => {
    if (!token) return;
    try {
      const [eventsData, quarantineData, proposalsData, schemasData] = await Promise.all([
        apiGet('/api/events?limit=25', token).catch(() => null),
        apiGet('/api/quarantine?limit=25', token).catch(() => null),
        apiGet('/api/proposals?limit=25', token).catch(() => null),
        apiGet('/api/schemas', token).catch(() => null),
      ]);

      const recentEvents = eventsData ? asList(eventsData, 'items', '/api/events') : [];
      if (quarantineData) {
        setQuarantineGroups(asList(quarantineData, 'items', '/api/quarantine'));
      }
      if (proposalsData) {
        setProposals(asList(proposalsData, 'items', '/api/proposals'));
      }
      if (schemasData) {
        setSchemas(asList(schemasData, 'schemas', '/api/schemas'));
      }

      if (recentEvents.length > 0) {
        setTransfers((prev) => {
          if (prev.length === 0) return prev;
          const usedEventIds = new Set(prev.map((t) => t.backendEventId).filter(Boolean));
          return prev.map((t) => {
            if (t.backendEventId) {
              const matched = recentEvents.find((ev) => String(ev._id || ev.id) === String(t.backendEventId));
              if (matched) {
                return {
                  ...t,
                  status: matched.status || t.status,
                  driftFingerprint: matched.driftFingerprint || t.driftFingerprint,
                  proposalId: matched.proposalId || t.proposalId,
                };
              }
              return t;
            }

            // Bind newly received event from matching source around dispatch window
            const candidate = recentEvents.find((ev) => {
              const evId = String(ev._id || ev.id || '');
              if (!evId || usedEventIds.has(evId)) return false;
              if (ev.sourceSlug && ev.sourceSlug !== t.sourceSlug) return false;
              const evMs = ev.receivedAt ? new Date(ev.receivedAt).getTime() : 0;
              return evMs >= t.dispatchedAt - 5000;
            });

            if (candidate) {
              const evId = String(candidate._id || candidate.id);
              usedEventIds.add(evId);
              return {
                ...t,
                backendEventId: evId,
                status: candidate.status || t.status,
                driftFingerprint: candidate.driftFingerprint || t.driftFingerprint,
                proposalId: candidate.proposalId || t.proposalId,
              };
            }
            return t;
          });
        });
      }
    } catch {
      /* background sync best-effort */
    }
  }, [token]);

  useEffect(() => {
    let active = true;
    apiGet('/api/sources', token)
      .then((data) => {
        if (!active) return;
        const list = asList(data, 'sources', '/api/sources');
        setSources(list);
        const preferred = list.find((s) => s.slug === 'sim-payments') || list[0];
        if (preferred?.slug) {
          setSelectedSourceSlug(preferred.slug);
        }
      })
      .catch(() => {
        if (active) setSources([]);
      })
      .finally(() => {
        if (active) setSourcesLoaded(true);
      });

    syncPipelineState();
    const removeRefetch = addRefetchCallback(syncPipelineState);
    return () => {
      active = false;
      removeRefetch();
    };
  }, [token, syncPipelineState, addRefetchCallback]);

  // Real-time SSE updates for transfers & proposals
  useEffect(() => {
    if (!lastEvent) return;
    const { event, data } = lastEvent;

    if (event && EVENT_STATUS_MAP[event] && data?.id) {
      const nextStatus = EVENT_STATUS_MAP[event];
      setTransfers((prev) =>
        prev.map((t) =>
          String(t.backendEventId) === String(data.id)
            ? {
              ...t,
              status: nextStatus,
              driftFingerprint: data.driftFingerprint || t.driftFingerprint,
            }
            : t
        )
      );
      if (event === 'event.quarantined' || event === 'event.delivered') {
        syncPipelineState();
      }
    }

    if (['proposal.created', 'proposal.approved', 'proposal.rejected', 'proposal.edited'].includes(event)) {
      syncPipelineState();
    }
  }, [lastEvent, syncPipelineState]);

  // Short adaptive poll while a recent transfer is still in-flight or waiting for proposal analysis
  useEffect(() => {
    const hasPendingTransfer = transfers.some((t) =>
      ['received', 'processing', 'requeue_pending'].includes(t.status)
    );
    const hasQuarantinedWithoutProposal = transfers.some(
      (t) =>
        t.status === 'quarantined' &&
        !proposals.some(
          (p) => p.status === 'pending_review' && (!t.driftFingerprint || p.driftFingerprint === t.driftFingerprint)
        )
    );

    if (!hasPendingTransfer && !hasQuarantinedWithoutProposal) {
      if (pollTimerRef.current) {
        clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
      return undefined;
    }

    pollTimerRef.current = setInterval(syncPipelineState, 1200);
    return () => {
      if (pollTimerRef.current) {
        clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, [transfers, proposals, syncPipelineState]);

  const selectedRecipient = RECIPIENTS.find((r) => r.id === selectedRecipientId) || RECIPIENTS[0];
  const selectedAmountObj = AMOUNTS.find((a) => a.value === selectedAmount) || AMOUNTS[1];

  async function handleSendPayment(e) {
    e.preventDefault();
    setSending(true);
    setError('');
    setRepairResult(null);

    const sourceSlug = selectedSourceSlug || 'sim-payments';
    const drift = selectedRecipient.drift;
    const dispatchedAt = Date.now();

    try {
      const res = await apiPost('/api/simulate', token, {
        sourceSlug,
        drift,
        count: 1,
        duplicates: 0,
      });

      const sent = res?.sent ?? 1;
      const accepted = res?.accepted ?? 0;
      const deduplicated = res?.deduplicated ?? 0;
      const statuses = res?.statuses || {};
      const statusText = Object.entries(statuses)
        .map(([code, n]) => `HTTP ${code} × ${n}`)
        .join(', ') || (accepted > 0 ? 'HTTP 200' : 'no response');

      const entry = {
        localId: `${dispatchedAt}-${Math.random().toString(36).slice(2, 7)}`,
        dispatchedAt,
        timestamp: new Date(dispatchedAt).toLocaleTimeString(),
        recipientName: selectedRecipient.name,
        bank: selectedRecipient.bank,
        amountLabel: selectedAmountObj.label,
        sourceSlug,
        drift,
        sent,
        accepted,
        deduplicated,
        statusText,
        status: accepted > 0 ? 'received' : 'failed',
        backendEventId: null,
        driftFingerprint: null,
      };

      setTransfers((prev) => [entry, ...prev].slice(0, 20));
      setSimulatorDisabled(false);
      await syncPipelineState();
    } catch (err) {
      if (err.status === 404 || err.code === 'NOT_FOUND' || err.message?.includes('404')) {
        setSimulatorDisabled(true);
        setError('Simulator API not enabled — set ENABLE_SIMULATOR_API=true in .env and restart the API.');
      } else {
        setError(err.friendlyMessage || err.message || 'Simulation request failed.');
      }
    } finally {
      setSending(false);
    }
  }

  const pendingProposals = proposals.filter(
    (p) =>
      p.status === 'pending_review' &&
      !(repairResult?.proposalId && String(p._id || p.id) === String(repairResult.proposalId))
  );
  const latestTransfer = transfers[0] || null;

  // Match active pending proposal: explicit selection -> latest transfer's fingerprint/proposal -> newest pending
  const activeProposal =
    pendingProposals.find((p) => String(p._id || p.id) === String(selectedProposalId)) ||
    pendingProposals.find(
      (p) =>
        (latestTransfer?.proposalId && String(p._id || p.id) === String(latestTransfer.proposalId)) ||
        (latestTransfer?.driftFingerprint && p.driftFingerprint === latestTransfer.driftFingerprint)
    ) ||
    pendingProposals[0] ||
    null;

  async function handleApprove() {
    if (!activeProposal) return;
    setApproving(true);
    setShowApproveConfirm(false);
    setError('');
    const id = activeProposal._id || activeProposal.id;
    try {
      const res = await apiPost(`/api/proposals/${id}/approve`, token, {
        currentSchemaVersion: activeProposal.baseSchemaVersion || activeProposal.currentSchemaVersion || 1,
        allowPartial: false,
      });
      setProposals((prev) =>
        prev.map((p) => (String(p._id || p.id) === String(id) ? { ...p, status: 'approved' } : p))
      );
      setRepairResult({
        proposalId: id,
        action: 'approved',
        eventType: activeProposal.eventType,
        newSchemaVersion: res?.newSchemaVersion,
        requeuedEvents: res?.requeuedEvents,
      });
      addToast('Schema fix approved and quarantined payments queued for redelivery!', 'success');
      setSelectedProposalId(null);
      await syncPipelineState();
    } catch (err) {
      const msg = err.friendlyMessage || err.message || 'Approval failed.';
      setError(msg);
      addToast(`Approve failed: ${msg}`, 'error');
    } finally {
      setApproving(false);
    }
  }

  async function handleReject() {
    if (!activeProposal) return;
    setRejecting(true);
    setError('');
    const id = activeProposal._id || activeProposal.id;
    try {
      await apiPost(`/api/proposals/${id}/reject`, token, {});
      setProposals((prev) =>
        prev.map((p) => (String(p._id || p.id) === String(id) ? { ...p, status: 'rejected' } : p))
      );
      setRepairResult({
        proposalId: id,
        action: 'rejected',
        eventType: activeProposal.eventType,
      });
      addToast('Proposal rejected.', 'info');
      setSelectedProposalId(null);
      await syncPipelineState();
    } catch (err) {
      const msg = err.friendlyMessage || err.message || 'Reject failed.';
      setError(msg);
      addToast(`Reject failed: ${msg}`, 'error');
    } finally {
      setRejecting(false);
    }
  }

  function renderRightPanel() {
    if (activeProposal) {
      const proposalId = activeProposal._id || activeProposal.id;
      const diffItems = normalizeDiffItems(activeProposal, schemas);
      const rationaleText =
        activeProposal.aiRationale ||
        activeProposal.rationale ||
        buildFallbackRationale(activeProposal, diffItems);
      const confidenceLabel = formatConfidence(activeProposal.aiConfidence ?? activeProposal.confidence);
      const replay = activeProposal.replayResults || activeProposal.replay || {};
      const matchedQuarantine = quarantineGroups.find(
        (q) => q.driftFingerprint === activeProposal.driftFingerprint
      );
      const totalChecked =
        replay.total ??
        activeProposal.affectedEventCount ??
        activeProposal.sampleEventCount ??
        matchedQuarantine?.count ??
        1;
      const passedCount = replay.passed ?? totalChecked;
      const breaking = Array.isArray(activeProposal.breakingChanges) ? activeProposal.breakingChanges : [];
      const hasBreaking = breaking.length > 0 || diffItems.some((d) => d.type === 'removed');

      return (
        <div className="card" style={{ borderLeft: '4px solid var(--status-quarantined)' }}>
          <div className="flex-between mb-3" style={{ gap: '0.5rem', flexWrap: 'wrap' }}>
            <div>
              <h2 className="card-title" style={{ marginBottom: '0.2rem' }}>
                Self-Healing & Repair Inspector
              </h2>
              <p className="text-xs text-muted">
                Hookmend caught a bank payload format change and quarantined it safely instead of dropping or rejecting the webhook.
              </p>
            </div>
            <StatusBadge status={activeProposal.status} />
          </div>

          {pendingProposals.length > 1 && (
            <div className="mb-3">
              <label className="form-label text-xs" htmlFor="demo-proposal-select">
                Pending repair proposals ({pendingProposals.length})
              </label>
              <select
                id="demo-proposal-select"
                className="form-select"
                value={String(proposalId)}
                onChange={(e) => setSelectedProposalId(e.target.value)}
              >
                {pendingProposals.map((p) => {
                  const pId = String(p._id || p.id);
                  return (
                    <option key={pId} value={pId}>
                      {p.eventType} ({(p.driftFingerprint || '').slice(0, 12)})
                    </option>
                  );
                })}
              </select>
            </div>
          )}

          {/* Gemini AI / Deterministic Baseline Analysis Card */}
          <div
            className="surface-2 rounded mb-3"
            style={{ padding: '1rem', border: '1px solid var(--border)' }}
          >
            <div className="flex-between mb-2" style={{ gap: '0.5rem', flexWrap: 'wrap' }}>
              <span style={{ fontWeight: 600, fontSize: '0.875rem' }}>
                Gemini AI Analysis
              </span>
              <div className="flex items-center gap-2">
                <span
                  className={`badge ${activeProposal.aiUsed ? 'badge-requeue_pending' : 'badge-received'}`}
                >
                  {activeProposal.aiUsed ? 'Gemini AI' : 'Deterministic Baseline'}
                </span>
                {confidenceLabel && (
                  <span className="text-xs text-muted font-mono">{confidenceLabel}</span>
                )}
              </div>
            </div>

            <p className="text-sm" style={{ marginBottom: '0.75rem' }}>
              {rationaleText}
            </p>

            {!activeProposal.aiUsed && activeProposal.aiFailureReason && (
              <p className="text-xs text-muted" style={{ marginBottom: '0.5rem' }}>
                Fallback reason: <code>{activeProposal.aiFailureReason}</code>
              </p>
            )}

            <div className="text-xs text-muted">
              Replay check: <strong>Tested against {passedCount}/{totalChecked} stuck payment{totalChecked === 1 ? '' : 's'} in memory</strong>
              {replay.failed > 0 && ` (${replay.failed} failed)`}
            </div>
          </div>

          {hasBreaking && (
            <div className="alert alert-danger mb-3" role="status">
              <strong>Breaking change detected:</strong>{' '}
              {breaking.length > 0
                ? breaking.map((b) => `${b.path} (${b.kind})`).join(', ')
                : 'A required field was removed or altered.'}
            </div>
          )}

          {/* Color-coded value-free structural diff */}
          <div className="mb-3">
            <div className="form-label mb-2">Structural Diff (Zero Payload Values)</div>
            {diffItems.length === 0 ? (
              <p className="text-xs text-muted">Schema widening generated from observed drift fingerprint.</p>
            ) : (
              <div className="diff-tree">
                {diffItems.map((d, idx) => (
                  <div key={`${d.path}-${idx}`} className={`diff-item diff-${d.type}`}>
                    <span className="diff-label">{d.type}</span>
                    <code className="text-xs">{d.path}</code>
                    {d.detail && (
                      <span className="text-xs text-muted" style={{ marginLeft: 'auto' }}>
                        {d.detail}
                      </span>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          {activeProposal.proposedSchema && (
            <details className="mb-4">
              <summary className="text-xs text-muted" style={{ cursor: 'pointer', marginBottom: '0.5rem' }}>
                Inspect proposed Draft-07 JSON Schema
              </summary>
              <CodeBlock
                code={activeProposal.proposedSchema}
                language="json"
                label={`${activeProposal.eventType} candidate schema`}
              />
            </details>
          )}

          <div className="flex gap-2" style={{ flexWrap: 'wrap' }}>
            <button
              id="demo-approve-btn"
              type="button"
              className="btn btn-primary"
              disabled={approving || rejecting}
              onClick={() => setShowApproveConfirm(true)}
            >
              {approving ? 'Approving…' : 'Approve Fix & Redeliver Payment'}
            </button>
            <button
              id="demo-reject-btn"
              type="button"
              className="btn btn-danger"
              disabled={approving || rejecting}
              onClick={handleReject}
            >
              {rejecting ? 'Rejecting…' : 'Reject Proposal'}
            </button>
          </div>

          {showApproveConfirm && (
            <ConfirmDialog
              title="Approve schema fix & redeliver payment?"
              body={`This promotes the updated "${activeProposal.eventType}" schema and requeues ${totalChecked} quarantined payment${totalChecked === 1 ? '' : 's'} for immediate delivery.`}
              confirmLabel="Approve Fix & Redeliver"
              onConfirm={handleApprove}
              onCancel={() => setShowApproveConfirm(false)}
            />
          )}
        </div>
      );
    }

    if (repairResult?.action === 'approved') {
      return (
        <div className="card" style={{ borderLeft: '4px solid var(--success)' }}>
          <div className="flex-between mb-2">
            <h2 className="card-title" style={{ marginBottom: 0 }}>Payment Redelivered</h2>
            <StatusBadge status="approved" />
          </div>
          <p className="text-sm" style={{ marginBottom: '0.75rem' }}>
            Schema proposal for <code>{repairResult.eventType}</code> was promoted transactionally
            {repairResult.newSchemaVersion ? ` to v${repairResult.newSchemaVersion}` : ''}, and{' '}
            <strong>{repairResult.requeuedEvents ?? 'all matching'}</strong> quarantined payment
            {repairResult.requeuedEvents === 1 ? ' was' : 's were'} queued for redelivery.
          </p>
          <div className="flex gap-2">
            <Link to="/feed" className="btn btn-secondary btn-sm">Inspect Live Feed →</Link>
            <Link to="/schemas" className="btn btn-ghost btn-sm">View Schema Versions →</Link>
          </div>
        </div>
      );
    }

    if (repairResult?.action === 'rejected') {
      return (
        <div className="card" style={{ borderLeft: '4px solid var(--danger)' }}>
          <div className="flex-between mb-2">
            <h2 className="card-title" style={{ marginBottom: 0 }}>Proposal Rejected</h2>
            <StatusBadge status="rejected" />
          </div>
          <p className="text-sm text-muted" style={{ marginBottom: '0.75rem' }}>
            The candidate schema update for <code>{repairResult.eventType}</code> was rejected. Quarantined payments remain safely held for manual review or future schema updates.
          </p>
          <div className="flex gap-2">
            <Link to="/quarantine" className="btn btn-secondary btn-sm">Inspect Quarantine →</Link>
          </div>
        </div>
      );
    }

    if (latestTransfer?.status === 'quarantined') {
      return (
        <div className="card" style={{ borderLeft: '4px solid var(--warning)' }}>
          <div className="flex-between mb-2">
            <h2 className="card-title" style={{ marginBottom: 0 }}>Drift Quarantined — Analyzing Fix…</h2>
            <StatusBadge status="quarantined" />
          </div>
          <p className="text-sm text-muted">
            Payment to <strong>{latestTransfer.recipientName}</strong> ({latestTransfer.bank}) did not match the active schema.
            Hookmend quarantined it instead of failing with HTTP 4xx and is synthesizing a schema repair proposal.
          </p>
        </div>
      );
    }

    if (latestTransfer?.status === 'delivered' || latestTransfer?.status === 'received') {
      const isDelivered = latestTransfer.status === 'delivered';
      return (
        <div
          className="card"
          style={{ borderLeft: `4px solid ${isDelivered ? 'var(--success)' : 'var(--accent)'}` }}
        >
          <div className="flex-between mb-2">
            <h2 className="card-title" style={{ marginBottom: 0 }}>
              {isDelivered ? 'Payment Verified & Delivered' : 'Payment Accepted — Validating…'}
            </h2>
            <StatusBadge status={latestTransfer.status} />
          </div>
          <p className="text-sm" style={{ marginBottom: '0.75rem' }}>
            Transfer of <strong>{latestTransfer.amountLabel}</strong> to{' '}
            <strong>{latestTransfer.recipientName}</strong> ({latestTransfer.bank}) passed:
          </p>
          <ul className="text-sm text-muted" style={{ paddingLeft: '1.25rem', lineHeight: 1.7 }}>
            <li>Raw-body <code>HMAC-SHA256</code> signature &amp; timestamp verification</li>
            <li>MongoDB idempotent deduplication before HTTP <code>200</code></li>
            <li>JSON Schema Draft-07 validation {isDelivered ? '& downstream delivery' : '(processing in worker)'}</li>
          </ul>
          <p className="text-xs text-muted mt-2">
            Try sending to <strong>Maya Lin</strong>, <strong>Rohan Mehta</strong>, <strong>Priya Nair</strong>, or <strong>Kabir Verma</strong> to trigger schema drift and see self-healing repair.
          </p>
        </div>
      );
    }

    return (
      <div className="card">
        <h2 className="card-title mb-2">Hookmend Self-Healing &amp; Repair Inspector</h2>
        <p className="text-sm text-muted" style={{ marginBottom: '1rem' }}>
          Pick a bank scenario on the left and click <strong>Send Payment</strong> to watch how Hookmend reacts:
        </p>
        <ul className="text-sm text-muted" style={{ paddingLeft: '1.25rem', lineHeight: 1.8 }}>
          <li><strong>Healthy transfers</strong> verify HMAC, deduplicate, pass Ajv schema checks, and deliver cleanly.</li>
          <li><strong>Drifted transfers</strong> enter <code>quarantined</code> instead of throwing HTTP <code>4xx</code> errors.</li>
          <li><strong>Repair proposals</strong> combine structural diffs, in-memory replay verification, and optional Gemini AI rationale for 1-click human approval.</li>
        </ul>
      </div>
    );
  }

  return (
    <div className="page page-enter" id="guided-demo-page">
      <ToastContainer />
      <h1 className="page-title">Guided Demo — Dummy Money Transfer</h1>
      <p className="page-subtitle">
        Send synthetic bank transfers through <code>sim-payments</code> to watch schema drift quarantine, AI/baseline schema repair, and one-click redelivery.
      </p>

      {/* Top disclaimer banner */}
      <div
        className="card mb-4"
        style={{
          padding: '0.85rem 1.25rem',
          background: 'var(--surface-2)',
          borderLeft: '4px solid var(--info)',
        }}
      >
        <span className="text-sm">
          <strong>Simulated Payment Demo</strong> — Synthetic test data routed through Hookmend (<code>sim-payments</code>). No real money moves.
        </span>
      </div>

      {simulatorDisabled && (
        <div className="demo-card mb-4" style={{ borderLeft: '4px solid var(--warning)' }}>
          <strong>Simulator API not enabled</strong>
          <p className="text-sm text-muted mt-1">
            Set <code>ENABLE_SIMULATOR_API=true</code> in <code>.env</code> and restart the API server to use this demo.
          </p>
        </div>
      )}

      {error && <div className="alert alert-danger mb-4" role="alert">{error}</div>}

      {sourcesLoaded && sources.length === 0 ? (
        <div className="card">
          <EmptyState
            title="No sources available"
            body="Register or seed a webhook source first (such as sim-payments), then come back to try the demo."
            action={{ label: 'Go to Sources', onClick: () => navigate('/sources') }}
          />
        </div>
      ) : (
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))',
            gap: '1.5rem',
            alignItems: 'start',
          }}
        >
          {/* Left Panel — Dummy Money Transfer App */}
          <div className="flex flex-col gap-4">
            <div className="card">
              <div className="flex-between mb-3">
                <h2 className="card-title" style={{ marginBottom: 0 }}>Dummy Money Transfer App</h2>
                <span className="badge badge-received">Source: {selectedSourceSlug}</span>
              </div>

              <form onSubmit={handleSendPayment}>
                <div className="form-group">
                  <span className="form-label">1. Select Recipient &amp; Bank Behavior</span>
                  <div className="flex flex-col gap-2">
                    {RECIPIENTS.map((r) => {
                      const isSelected = r.id === selectedRecipientId;
                      return (
                        <button
                          key={r.id}
                          type="button"
                          aria-pressed={isSelected}
                          onClick={() => setSelectedRecipientId(r.id)}
                          className={`list-item ${isSelected ? 'active' : ''}`}
                          style={{
                            textAlign: 'left',
                            background: isSelected ? 'var(--surface-2)' : 'var(--surface)',
                            border: `1px solid ${isSelected ? 'var(--accent)' : 'var(--border)'}`,
                            borderRadius: 'var(--radius-sm)',
                            padding: '0.65rem 0.85rem',
                          }}
                        >
                          <div className="flex-between" style={{ gap: '0.5rem' }}>
                            <strong className="text-sm">{r.name} ({r.bank})</strong>
                            <code className="text-xs text-muted">{r.drift}</code>
                          </div>
                          <div className="text-xs text-muted mt-1">{r.summary}</div>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="form-group">
                  <span className="form-label">2. Transfer Amount (Demo Presentation)</span>
                  <div className="flex gap-2" style={{ flexWrap: 'wrap' }}>
                    {AMOUNTS.map((amt) => {
                      const isSelected = amt.value === selectedAmount;
                      return (
                        <button
                          key={amt.value}
                          type="button"
                          aria-pressed={isSelected}
                          className={`btn btn-sm ${isSelected ? 'btn-primary' : 'btn-secondary'}`}
                          onClick={() => setSelectedAmount(amt.value)}
                        >
                          {amt.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <button
                  id="demo-send-payment-btn"
                  type="submit"
                  className="btn btn-primary w-full"
                  disabled={sending}
                >
                  {sending ? 'Sending Payment…' : `Send Payment (${selectedAmountObj.label} to ${selectedRecipient.name})`}
                </button>
              </form>
            </div>

            {/* Session Recent Transfers */}
            <div className="card">
              <div className="flex-between mb-3">
                <h2 className="card-title" style={{ marginBottom: 0 }}>Recent Transfers ({transfers.length})</h2>
                <div className="flex gap-2">
                  <Link to="/feed" className="text-xs">Live Feed →</Link>
                  <Link to="/proposals" className="text-xs">Proposals →</Link>
                </div>
              </div>

              {transfers.length === 0 ? (
                <p className="text-sm text-muted">
                  No transfers sent in this session yet. Choose a recipient above and click <strong>Send Payment</strong>.
                </p>
              ) : (
                <div className="flex flex-col gap-2">
                  {transfers.map((t) => (
                    <div
                      key={t.localId}
                      className="surface-2 rounded"
                      style={{
                        padding: '0.65rem 0.85rem',
                        border: '1px solid var(--border)',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: '0.75rem',
                        flexWrap: 'wrap',
                      }}
                    >
                      <div>
                        <div className="text-sm font-semibold">
                          {t.recipientName} <span className="text-xs text-muted">({t.bank})</span> · {t.amountLabel}
                        </div>
                        <div className="text-xs text-muted">
                          <code>{t.drift}</code> · {t.accepted}/{t.sent} accepted ({t.statusText}) · {t.timestamp}
                        </div>
                      </div>
                      <StatusBadge status={t.status} />
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* Right Panel — Hookmend Self-Healing & Gemini Repair Inspector */}
          <div>{renderRightPanel()}</div>
        </div>
      )}
    </div>
  );
}
