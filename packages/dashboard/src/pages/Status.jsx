/**
 * src/pages/Status.jsx — (D46)
 * System health, event breakdown, proposal counts, queue metrics, and SSE client counts.
 * Data from GET /api/stats.
 */

import React, { useState, useEffect, useCallback } from 'react';
import { useAuth } from '../context/AuthContext.jsx';
import { useSse } from '../context/SseContext.jsx';
import { apiGet } from '../api/client.js';
import Skeleton from '../components/shared/Skeleton.jsx';
import InfoTip from '../components/shared/InfoTip.jsx';

export default function Status() {
  const { token } = useAuth();
  const { sseStatus, addRefetchCallback } = useSse();

  const [stats, setStats] = useState(null);
  const [sourcesCount, setSourcesCount] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [lastUpdated, setLastUpdated] = useState(null);

  useEffect(() => {
    document.title = 'Hookmend — Status';
  }, []);

  const fetchStats = useCallback(async () => {
    setError('');
    try {
      const [data, srcData] = await Promise.all([
        apiGet('/api/stats', token),
        apiGet('/api/sources', token).catch(() => null),
      ]);
      const byStatus = data?.byStatus || data?.events || {};
      const eventCounts = {
        received: Number(byStatus.received || 0),
        processing: Number(byStatus.processing || 0),
        delivered: Number(byStatus.delivered || 0),
        quarantined: Number(byStatus.quarantined || 0),
        failed: Number(byStatus.failed || 0),
        dead: Number(byStatus.dead || 0),
        requeue_pending: Number(byStatus.requeue_pending || 0),
      };
      setStats({
        ...data,
        byStatus,
        eventCounts,
        pendingProposals: typeof data?.pendingProposals === 'number' ? data.pendingProposals : Number(data?.proposals?.pending_review || 0),
        sseClients: Number(data?.sseClients || 0),
        queues: data?.queues || {},
      });
      if (Array.isArray(srcData)) {
        setSourcesCount(srcData.length);
      } else if (Array.isArray(srcData?.sources)) {
        setSourcesCount(srcData.sources.length);
      }
      setLastUpdated(new Date());
    } catch (e) {
      setError(e.friendlyMessage || e.message);
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    fetchStats();
    // Poll stats every 10 seconds for fresh counters
    const timer = setInterval(fetchStats, 10000);
    const removeRefetch = addRefetchCallback(fetchStats);
    return () => {
      clearInterval(timer);
      removeRefetch();
    };
  }, [fetchStats, addRefetchCallback]);

  const eventCounts = stats?.eventCounts || stats?.byStatus || stats?.events || {};
  const pendingProposals = stats?.pendingProposals ?? stats?.proposals?.pending_review ?? 0;
  const queueCounts = stats?.queues || {};

  const isHealthy = (eventCounts.dead ?? 0) === 0 && (eventCounts.failed ?? 0) === 0;

  return (
    <div className="page page-enter" id="status-page">
      <div className="page-header flex-between" style={{ marginBottom: '0.75rem' }}>
        <div>
          <h1 className="page-title">System Status</h1>
          <p className="page-subtitle">
            Real-time pipeline health, event counters, BullMQ queues, and throughput.{' '}
            <InfoTip label="What is this?" tip="Live gateway diagnostics showing event progression, retry counts, queue backpressure, and connected SSE operator clients." />
          </p>
        </div>
        <div className="flex gap-2 align-center">
          {lastUpdated && (
            <span className="text-xs text-muted">
              Updated {lastUpdated.toLocaleTimeString()}
            </span>
          )}
          <button id="refresh-stats-btn" className="btn btn-ghost" onClick={fetchStats}>
            ↺ Refresh
          </button>
        </div>
      </div>

      {error && <div className="alert alert-danger" role="alert">{error}</div>}

      {/* Overall Health Banner */}
      {!loading && stats && (
        <div
          className="card mb-4"
          style={{
            borderLeft: `4px solid ${isHealthy ? 'var(--success)' : 'var(--danger)'}`,
            padding: '1rem 1.25rem',
            background: isHealthy ? 'rgba(34, 197, 94, 0.05)' : 'rgba(239, 68, 68, 0.05)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
            <span style={{ fontSize: '1.25rem', color: isHealthy ? 'var(--success)' : 'var(--danger)' }}>
              {isHealthy ? '✓' : '⚠️'}
            </span>
            <div>
              <div style={{ fontWeight: 600, fontSize: '0.95rem' }}>
                {isHealthy ? 'All Systems Healthy' : 'Action Required'}
              </div>
              <div className="text-xs text-muted" style={{ marginTop: '0.2rem' }}>
                {isHealthy
                  ? 'All events are being ingested, validated, and forwarded downstream normally with zero dead events.'
                  : `${eventCounts.dead ?? 0} dead event(s) and ${eventCounts.failed ?? 0} retry failure(s) detected. Check downstream endpoints.`}
              </div>
            </div>
          </div>
        </div>
      )}

      {loading && !stats ? (
        <div className="loading-state">
          <Skeleton lines={5} label="Loading metrics…" />
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          {/* Top overview cards */}
          <div className="stats-grid">
            <div className="stat-card">
              <div className="stat-label">Active Sources</div>
              <div className="stat-value">{sourcesCount ?? stats?.sourcesCount ?? 0}</div>
              <div className="stat-sub">Registered endpoints</div>
            </div>

            <div className="stat-card">
              <div className="stat-label">Delivered Events</div>
              <div className="stat-value text-success">{eventCounts.delivered ?? 0}</div>
              <div className="stat-sub">Forwarded downstream</div>
            </div>

            <div className="stat-card">
              <div className="stat-label">
                Quarantined Events{' '}
                <InfoTip label="?" tip="Events held because their JSON shape didn't match the active schema." />
              </div>
              <div className="stat-value text-warning">{eventCounts.quarantined ?? 0}</div>
              <div className="stat-sub">Awaiting operator review</div>
            </div>

            <div className="stat-card">
              <div className="stat-label">
                Dead Events{' '}
                <InfoTip label="?" tip="Events that exceeded all delivery retries or encountered unrecoverable errors." />
              </div>
              <div className="stat-value text-danger">{eventCounts.dead ?? 0}</div>
              <div className="stat-sub">Exhausted retry budget</div>
            </div>

            <div className="stat-card">
              <div className="stat-label">
                Pending Proposals{' '}
                <InfoTip label="?" tip="Candidate schema repairs generated by Hookmend awaiting human review." />
              </div>
              <div className="stat-value text-accent">{pendingProposals}</div>
              <div className="stat-sub">Ready for review</div>
            </div>

            <div className="stat-card">
              <div className="stat-label">SSE Subscribers</div>
              <div className="stat-value">{stats?.sseClients ?? 0}</div>
              <div className="stat-sub">Connection: {sseStatus}</div>
            </div>
          </div>

          {/* Event Status Breakdown */}
          <div className="card">
            <h2 className="card-title mb-3">Event Pipeline Counters</h2>
            <div className="grid-3 gap-3">
              <div className="p-3 surface-2 rounded">
                <div className="text-xs text-muted">Received</div>
                <div className="text-lg font-bold">{eventCounts.received ?? 0}</div>
                <div className="text-xs text-muted">Ingested & stored</div>
              </div>
              <div className="p-3 surface-2 rounded">
                <div className="text-xs text-muted">Processing</div>
                <div className="text-lg font-bold">{eventCounts.processing ?? 0}</div>
                <div className="text-xs text-muted">Active in BullMQ</div>
              </div>
              <div className="p-3 surface-2 rounded">
                <div className="text-xs text-muted">Requeue Pending</div>
                <div className="text-lg font-bold">{eventCounts.requeue_pending ?? 0}</div>
                <div className="text-xs text-muted">Queued to re-dispatch</div>
              </div>
              <div className="p-3 surface-2 rounded">
                <div className="text-xs text-muted">Failed (retrying)</div>
                <div className="text-lg font-bold">{eventCounts.failed ?? 0}</div>
                <div className="text-xs text-muted">Backoff retry active</div>
              </div>
              <div className="p-3 surface-2 rounded">
                <div className="text-xs text-muted">Quarantined</div>
                <div className="text-lg font-bold text-warning">{eventCounts.quarantined ?? 0}</div>
                <div className="text-xs text-muted">Schema drift detected</div>
              </div>
              <div className="p-3 surface-2 rounded">
                <div className="text-xs text-muted">Delivered</div>
                <div className="text-lg font-bold text-success">{eventCounts.delivered ?? 0}</div>
                <div className="text-xs text-muted">200 OK from downstream</div>
              </div>
            </div>
          </div>

          {/* Queue & Worker Metrics */}
          {Object.keys(queueCounts).length > 0 && (
            <div className="card">
              <h2 className="card-title mb-3">BullMQ Queue Metrics</h2>
              <div className="table-responsive">
                <table className="table" aria-label="Queue metrics table">
                  <thead>
                    <tr>
                      <th>Queue</th>
                      <th>Active</th>
                      <th>Waiting</th>
                      <th>Delayed</th>
                      <th>Failed</th>
                      <th>Completed</th>
                    </tr>
                  </thead>
                  <tbody>
                    {Object.entries(queueCounts).map(([queueName, counts]) => (
                      <tr key={queueName}>
                        <td className="font-semibold">{queueName}</td>
                        <td>{counts.active ?? 0}</td>
                        <td>{counts.waiting ?? 0}</td>
                        <td>{counts.delayed ?? 0}</td>
                        <td>{counts.failed ?? 0}</td>
                        <td>{counts.completed ?? 0}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
