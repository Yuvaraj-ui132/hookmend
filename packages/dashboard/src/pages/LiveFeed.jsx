/**
 * src/pages/LiveFeed.jsx — (D46)
 * Real-time event stream with source/status filters.
 * NEVER renders payload, headers, or rawBodyHash.
 * Capped at 200 entries in memory.
 * Route: /feed
 */
import React, { useState, useEffect, useCallback } from 'react';
import { useSse } from '../context/SseContext.jsx';
import { useAuth } from '../context/AuthContext.jsx';
import { apiGet, asList } from '../api/client.js';
import StatusBadge from '../components/StatusBadge.jsx';
import EmptyState from '../components/shared/EmptyState.jsx';
import Skeleton from '../components/shared/Skeleton.jsx';

const MAX_ENTRIES = 200;

const EVENT_TO_STATUS = {
  'event.received':        'received',
  'event.processing':      'processing',
  'event.delivered':       'delivered',
  'event.quarantined':     'quarantined',
  'event.failed':          'failed',
  'event.dead':            'dead',
  'event.requeue_pending': 'requeue_pending',
};

function relTime(dt) {
  const diff = Date.now() - new Date(dt).getTime();
  if (diff < 60000) return `${Math.floor(diff / 1000)}s ago`;
  if (diff < 3600000) return `${Math.floor(diff / 60000)}m ago`;
  return new Date(dt).toLocaleTimeString();
}

function exactTime(dt) {
  return new Date(dt).toLocaleString();
}

export default function LiveFeed() {
  const { lastEvent, addRefetchCallback } = useSse();
  const { token } = useAuth();

  const [entries, setEntries] = useState([]);
  const [filterSource, setFilterSource] = useState('');
  const [filterStatus, setFilterStatus] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [paused, setPaused] = useState(false);
  const [pendingCount, setPendingCount] = useState(0);
  const [pendingBuffer, setPendingBuffer] = useState([]);

  useEffect(() => {
    document.title = 'Hookmend — Live Feed';
  }, []);

  const fetchRecent = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const data = await apiGet('/api/events?limit=100', token);
      const events = asList(data, 'items', '/api/events').map((ev) => ({
        id:         ev._id || ev.id || ev.eventId,
        sourceSlug: ev.sourceSlug,
        eventType:  ev.eventType,
        status:     ev.status,
        receivedAt: ev.receivedAt,
        // NEVER include payload, headers, rawBodyHash
      }));
      setEntries(events.slice(0, MAX_ENTRIES));
    } catch (e) {
      setError(e.friendlyMessage || e.message);
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    fetchRecent();
    return addRefetchCallback(fetchRecent);
  }, [fetchRecent, addRefetchCallback]);

  // Apply live updates (handle pause buffer)
  useEffect(() => {
    if (!lastEvent) return;
    const { event, data } = lastEvent;
    const newStatus = EVENT_TO_STATUS[event];
    if (!newStatus || !data?.id) return;

    const updated = {
      id:         data.id,
      sourceSlug: data.sourceSlug,
      eventType:  data.eventType,
      status:     newStatus,
      receivedAt: data.receivedAt,
    };

    if (paused) {
      setPendingBuffer((prev) => [updated, ...prev]);
      setPendingCount((n) => n + 1);
      return;
    }

    setEntries((prev) => {
      const existing = prev.findIndex((e) => e.id === data.id);
      if (existing >= 0) {
        const next = [...prev];
        next[existing] = updated;
        return next;
      }
      return [updated, ...prev].slice(0, MAX_ENTRIES);
    });
  }, [lastEvent, paused]);

  function resume() {
    setPaused(false);
    setPendingCount(0);
    if (pendingBuffer.length > 0) {
      setEntries((prev) => {
        const merged = [...pendingBuffer, ...prev];
        return merged.slice(0, MAX_ENTRIES);
      });
      setPendingBuffer([]);
    }
  }

  const visible = entries.filter((e) => {
    if (filterSource && e.sourceSlug !== filterSource) return false;
    if (filterStatus && e.status !== filterStatus) return false;
    return true;
  });

  const sources = [...new Set(entries.map((e) => e.sourceSlug).filter(Boolean))].sort();

  return (
    <section aria-label="Live event feed" className="page-enter">
      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', marginBottom: '0.5rem' }}>
        <div>
          <h1 className="page-title">Live Feed</h1>
          <p className="page-subtitle">Watch webhook events arrive and flow through the pipeline in real time.</p>
        </div>
        <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', marginTop: '0.25rem' }}>
          <button
            className={`btn ${paused ? 'btn-primary' : 'btn-ghost'}`}
            onClick={() => paused ? resume() : setPaused(true)}
          >
            {paused
              ? pendingCount > 0
                ? `Resume (${pendingCount} new)`
                : 'Resume'
              : 'Pause'}
          </button>
          <button id="live-refresh-btn" className="btn btn-ghost" onClick={fetchRecent}>
            ↺ Refresh
          </button>
        </div>
      </div>

      {/* Sticky filter bar */}
      <div className="filters" style={{ position: 'sticky', top: 0, background: 'var(--bg)', zIndex: 10, padding: '0.5rem 0' }}>
        <select
          id="live-filter-source"
          className="filter-select"
          value={filterSource}
          onChange={(e) => setFilterSource(e.target.value)}
          aria-label="Filter by source"
        >
          <option value="">All sources</option>
          {sources.map((s) => <option key={s} value={s}>{s}</option>)}
        </select>

        <select
          id="live-filter-status"
          className="filter-select"
          value={filterStatus}
          onChange={(e) => setFilterStatus(e.target.value)}
          aria-label="Filter by status"
        >
          <option value="">All statuses</option>
          {Object.values(EVENT_TO_STATUS).filter((v, i, a) => a.indexOf(v) === i).map((s) => (
            <option key={s} value={s}>{s}</option>
          ))}
        </select>
      </div>

      {loading && <Skeleton lines={5} />}
      {error && <div className="state-box error" role="alert">{error}</div>}

      {!loading && !error && (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Time</th>
                <th>Source</th>
                <th>Event type</th>
                <th>Status</th>
                <th>ID</th>
              </tr>
            </thead>
            <tbody>
              {visible.length === 0 && (
                <tr>
                  <td colSpan={5}>
                    <EmptyState
                      title="No events match the current filters."
                      body="Try changing the source or status filter, or wait for new events to arrive."
                    />
                  </td>
                </tr>
              )}
              {visible.map((ev) => (
                <tr key={ev.id} style={{ animation: 'rowEnter 0.2s ease' }}>
                  <td
                    className="text-xs text-muted font-mono"
                    title={exactTime(ev.receivedAt)}
                  >
                    {ev.receivedAt ? relTime(ev.receivedAt) : '—'}
                  </td>
                  <td className="text-sm">{ev.sourceSlug || '—'}</td>
                  <td className="text-sm font-mono">{ev.eventType || '—'}</td>
                  <td><StatusBadge status={ev.status} /></td>
                  <td className="text-xs text-muted font-mono">{String(ev.id || '').slice(-8)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
