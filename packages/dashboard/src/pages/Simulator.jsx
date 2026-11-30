/**
 * src/pages/Simulator.jsx — (D41, D46)
 * Interactive webhook testing interface.
 * Dispatches synthetic signed webhooks into the ingest pipeline with configurable drift presets.
 * NEVER renders payload values (D22, D46).
 */

import React, { useState, useEffect, useCallback } from 'react';
import { useAuth } from '../context/AuthContext.jsx';
import { apiGet, apiPost, asList } from '../api/client.js';
import StatusBadge from '../components/StatusBadge.jsx';
import EmptyState from '../components/shared/EmptyState.jsx';
import InfoTip from '../components/shared/InfoTip.jsx';

const DRIFT_PRESETS = [
  { value: 'none', label: 'none (Valid baseline payment event)' },
  { value: 'add_currency', label: 'add_currency (extra unmapped field "currency")' },
  { value: 'amount_string', label: 'amount_string ("amount" sent as string instead of integer)' },
  { value: 'remove_utr', label: 'remove_utr (required "utr" field omitted)' },
  { value: 'remove_orderId', label: 'remove_orderId (required "orderId" field omitted)' },
  { value: 'all', label: 'all (combined drift mutations)' },
];

export default function Simulator() {
  const { token } = useAuth();

  const [sources, setSources] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  // Form fields
  const [sourceId, setSourceId] = useState('');
  const [drift, setDrift] = useState('add_currency');
  const [count, setCount] = useState(1);
  const [simulating, setSimulating] = useState(false);
  const [results, setResults] = useState([]);

  useEffect(() => {
    document.title = 'Hookmend — Webhook Simulator';
  }, []);

  const fetchSources = useCallback(async () => {
    setLoading(true);
    try {
      const data = await apiGet('/api/sources', token);
      const list = asList(data, 'sources', '/api/sources');
      setSources(list);
      if (list.length > 0) {
        const preferred = list.find((s) => s.slug === 'sim-payments') || list[0];
        setSourceId((prev) => prev || preferred._id || preferred.id);
      }
    } catch (e) {
      setError(e.friendlyMessage || e.message);
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    fetchSources();
  }, [fetchSources]);

  async function handleSimulate(e) {
    e.preventDefault();
    if (!sourceId) {
      setError('Please select a webhook source.');
      return;
    }
    setError('');
    setSimulating(true);

    const selectedSource = sources.find((s) => (s._id || s.id) === sourceId);
    const sourceSlug = selectedSource?.slug || 'sim-payments';

    try {
      const numCount = Number(count) || 1;
      const payload = {
        sourceSlug,
        drift,
        count: numCount,
        duplicates: 0,
      };
      const res = await apiPost('/api/simulate', token, payload);
      const sent = res?.sent ?? numCount;
      const accepted = res?.accepted ?? 0;
      const deduplicated = res?.deduplicated ?? 0;
      const statuses = res?.statuses || {};
      const statusSummary = Object.entries(statuses)
        .map(([code, n]) => `HTTP ${code} × ${n}`)
        .join(', ') || '-';
      const newResult = {
        timestamp: new Date().toLocaleTimeString(),
        sourceSlug,
        drift,
        sent,
        accepted,
        deduplicated,
        statusSummary,
        status: accepted > 0 ? 'received' : 'failed',
      };
      setResults((prev) => [newResult, ...prev].slice(0, 50));
    } catch (err) {
      setError(`Simulation failed: ${err.friendlyMessage || err.message}`);
    } finally {
      setSimulating(false);
    }
  }

  return (
    <div className="page page-enter" id="simulator-page">
      <div className="page-header" style={{ marginBottom: '1rem' }}>
        <h1 className="page-title">Webhook Simulator</h1>
        <p className="page-subtitle">
          Generate and inject synthetic signed webhooks into the ingestion pipeline to test validation, drift detection, and quarantine.{' '}
          <InfoTip label="What is simulation?" tip="Sends synthetically generated payloads with valid HMAC signatures to test gateway behavior under controlled schema drift scenarios." />
        </p>
      </div>

      {error && <div className="alert alert-danger" role="alert">{error}</div>}

      <div className="grid-sidebar-layout">
        <div className="card">
          <h2 className="card-title mb-3">Simulation Configuration</h2>
          <form onSubmit={handleSimulate}>
            <div className="form-group mb-3">
              <label className="form-label" htmlFor="sim-source-select">Target Webhook Source</label>
              {loading ? (
                <div className="text-xs text-muted">Loading sources…</div>
              ) : (
                <select
                  id="sim-source-select"
                  className="form-input"
                  value={sourceId}
                  onChange={(e) => setSourceId(e.target.value)}
                  required
                >
                  {sources.map((s) => (
                    <option key={s._id || s.id} value={s._id || s.id}>
                      {s.slug} ({s.adapter})
                    </option>
                  ))}
                </select>
              )}
            </div>

            <div className="form-group mb-3">
              <label className="form-label" htmlFor="sim-event-type-input">Payload Event</label>
              <input
                id="sim-event-type-input"
                className="form-input"
                type="text"
                value="payment.created"
                readOnly
              />
            </div>

            <div className="form-group mb-3">
              <label className="form-label" htmlFor="sim-drift-select">
                Drift Mutation Preset{' '}
                <InfoTip label="?" tip="Configures what structural mutation to apply to the simulated webhook payload." />
              </label>
              <select
                id="sim-drift-select"
                className="form-input"
                value={drift}
                onChange={(e) => setDrift(e.target.value)}
              >
                {DRIFT_PRESETS.map((p) => (
                  <option key={p.value} value={p.value}>
                    {p.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="form-group mb-4">
              <label className="form-label" htmlFor="sim-count-input">Number of Events to Send</label>
              <input
                id="sim-count-input"
                className="form-input"
                type="number"
                min="1"
                max="20"
                value={count}
                onChange={(e) => setCount(Math.max(1, Math.min(20, parseInt(e.target.value, 10) || 1)))}
              />
            </div>

            <button
              id="send-simulation-btn"
              type="submit"
              className="btn btn-primary w-full"
              disabled={simulating || loading || sources.length === 0}
            >
              {simulating ? 'Dispatching Events…' : 'Dispatch Synthetic Webhook'}
            </button>
          </form>
        </div>

        <div className="card">
          <h2 className="card-title mb-3">Simulation History ({results.length})</h2>
          {results.length === 0 ? (
            <div className="empty-state">
              No simulated events dispatched yet in this session.
            </div>
          ) : (
            <div className="table-responsive">
              <table className="table" aria-label="Simulation results table">
                <thead>
                  <tr>
                    <th>Time</th>
                    <th>Source</th>
                    <th>Drift</th>
                    <th>Accepted / Sent</th>
                    <th>HTTP Statuses</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {results.map((r, i) => (
                    <tr key={`${r.sourceSlug}-${r.drift}-${i}`}>
                      <td className="text-xs text-muted">{r.timestamp}</td>
                      <td><code>{r.sourceSlug}</code></td>
                      <td><span className="badge">{r.drift}</span></td>
                      <td>
                        <code className="text-xs">{r.accepted}/{r.sent}</code>
                        {r.deduplicated > 0 && (
                          <span className="text-xs text-muted"> ({r.deduplicated} dedup)</span>
                        )}
                      </td>
                      <td><code className="text-xs">{r.statusSummary}</code></td>
                      <td>
                        <StatusBadge status={r.status} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
