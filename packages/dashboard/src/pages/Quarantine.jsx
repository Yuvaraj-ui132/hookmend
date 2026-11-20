/**
 * src/pages/Quarantine.jsx — (D46)
 * Lists quarantined events, shows diff/fingerprint, allows manual requeue.
 * NEVER renders payload or headers.
 */
import React, { useState, useEffect, useCallback } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../context/AuthContext.jsx';
import { useSse } from '../context/SseContext.jsx';
import { apiGet, apiPost, asList } from '../api/client.js';
import StatusBadge from '../components/StatusBadge.jsx';
import EmptyState from '../components/shared/EmptyState.jsx';
import Skeleton from '../components/shared/Skeleton.jsx';
import InfoTip from '../components/shared/InfoTip.jsx';

export default function Quarantine() {
  const { token } = useAuth();
  const { lastEvent, addRefetchCallback } = useSse();
  const [events, setEvents] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [requeueing, setRequeueing] = useState(null);
  const [msg, setMsg] = useState('');

  useEffect(() => { document.title = 'Hookmend — Quarantine'; }, []);

  const fetchEvents = useCallback(async () => {
    setLoading(true); setError('');
    try {
      const data = await apiGet('/api/quarantine?limit=100', token);
      setEvents(asList(data, 'items', '/api/quarantine'));
    } catch (e) {
      setError(e.friendlyMessage || e.message);
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    fetchEvents();
    return addRefetchCallback(fetchEvents);
  }, [fetchEvents, addRefetchCallback]);

  useEffect(() => {
    if (!lastEvent) return;
    if (lastEvent.event === 'event.quarantined') fetchEvents();
  }, [lastEvent, fetchEvents]);

  async function requeue(id) {
    setRequeueing(id);
    try {
      await apiPost(`/api/events/${id}/requeue`, token, {});
      setMsg('Event requeued successfully.');
      fetchEvents();
    } catch (e) {
      setMsg(`Requeue failed: ${e.friendlyMessage || e.message}`);
    } finally {
      setRequeueing(null);
    }
  }

  return (
    <section aria-label="Quarantined events" className="page-enter">
      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', marginBottom: '0.5rem' }}>
        <div>
          <h1 className="page-title">Quarantine — Events Needing Review</h1>
          <p className="page-subtitle">
            Events whose payload structure doesn't match the registered schema are held here.{' '}
            <InfoTip label="What is quarantine?" tip="Events are quarantined when their payload structure doesn't match the registered JSON Schema for that event type." />
          </p>
        </div>
        <button id="quarantine-refresh-btn" className="btn btn-ghost" onClick={fetchEvents}>↺ Refresh</button>
      </div>

      {msg && <p className="form-hint" style={{ marginBottom: '.5rem' }} role="status">{msg}</p>}
      {loading && <Skeleton lines={4} />}
      {error && <div className="state-box error" role="alert">{error}</div>}

      {!loading && !error && (
        events.length === 0 ? (
          <EmptyState
            title="No quarantined events"
            body="All events have been delivered or approved. Check back when new events arrive."
          />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Source</th>
                  <th>Event type</th>
                  <th>Status</th>
                  <th>
                    <span>Drift fingerprint</span>{' '}
                    <InfoTip label="?" tip="A hash of the structural differences detected in this event's payload schema." />
                  </th>
                  <th>Count</th>
                  <th>Last seen</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {events.map((ev, idx) => {
                  const id = ev._id || ev.id || ev.driftFingerprint || idx;
                  const sourceDisplay = ev.sourceSlug || (ev.sourceId ? String(ev.sourceId).slice(-8) : '—');
                  const statusDisplay = ev.status || 'quarantined';
                  const timeDisplay = ev.receivedAt || ev.lastSeen || ev.firstSeen;
                  return (
                    <tr key={id}>
                      <td className="text-sm">{sourceDisplay}</td>
                      <td className="text-sm font-mono">{ev.eventType || '—'}</td>
                      <td><StatusBadge status={statusDisplay} /></td>
                      <td className="text-xs font-mono text-muted">{(ev.driftFingerprint || '—').slice(0, 16)}</td>
                      <td className="text-xs">{ev.count ?? '1'}</td>
                      <td className="text-xs text-muted">{timeDisplay ? new Date(timeDisplay).toLocaleString() : '—'}</td>
                      <td>
                        <div style={{ display: 'flex', gap: '0.4rem' }}>
                          {ev.proposalId && (
                            <Link
                              to="/proposals"
                              className="btn btn-ghost btn-sm"
                              style={{ fontSize: '0.75rem' }}
                            >
                              Review proposal
                            </Link>
                          )}
                          <button
                            id={`requeue-btn-${id}`}
                            className="btn btn-secondary btn-sm"
                            disabled={requeueing === id}
                            onClick={() => requeue(id)}
                          >
                            {requeueing === id ? 'Requeuing…' : 'Requeue'}
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )
      )}
    </section>
  );
}
