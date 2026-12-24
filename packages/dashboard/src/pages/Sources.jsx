/**
 * src/pages/Sources.jsx — (D38, D46)
 * Source configuration management. NEVER renders secret values or payload contents.
 */
import React, { useState, useEffect, useCallback } from 'react';
import { useAuth } from '../context/AuthContext.jsx';
import { useSse } from '../context/SseContext.jsx';
import { apiGet, apiPost, apiPatch, apiDel, asList } from '../api/client.js';
import EmptyState from '../components/shared/EmptyState.jsx';
import Skeleton from '../components/shared/Skeleton.jsx';
import ConfirmDialog from '../components/shared/ConfirmDialog.jsx';
import InfoTip from '../components/shared/InfoTip.jsx';
import { useToast } from '../components/shared/Toast.jsx';

export const ADAPTER_HEADERS = {
  'generic-hmac': {
    sig: 'x-gateway-signature',
    ts: 'x-gateway-timestamp',
    delivery: 'x-gateway-delivery-id',
  },
  github: {
    sig: 'x-hub-signature-256',
    delivery: 'x-github-delivery',
    eventType: 'x-github-event',
  },
};

function copyToClipboard(text) {
  try { navigator.clipboard.writeText(text); } catch { /* ignore */ }
}

function formatRelativeTime(iso) {
  const ms = new Date(iso).getTime();
  if (!Number.isFinite(ms)) return 'unknown';
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return `${Math.floor(diffHr / 24)}d ago`;
}

function formatDateTime(iso) {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return 'unknown';
  return d.toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
}

export default function Sources() {
  const { token } = useAuth();
  const { lastEvent, addRefetchCallback } = useSse();
  const { addToast, ToastContainer } = useToast();

  const [sources, setSources] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const [showCreate, setShowCreate] = useState(false);
  const [slug, setSlug] = useState('');
  const [adapter, setAdapter] = useState('generic-hmac');
  const [secretEnvVar, setSecretEnvVar] = useState('');
  const [downstreamUrl, setDownstreamUrl] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [formErr, setFormErr] = useState('');

  const [editingId, setEditingId] = useState(null);
  const [editUrl, setEditUrl] = useState('');

  const [deleteTarget, setDeleteTarget] = useState(null);
  const [endRotationTarget, setEndRotationTarget] = useState(null);

  useEffect(() => { document.title = 'Hookmend — Sources'; }, []);

  const fetchSources = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const data = await apiGet('/api/sources', token);
      setSources(asList(data, 'sources', '/api/sources'));
    } catch (e) {
      setError(e.friendlyMessage || e.message);
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    fetchSources();
    return addRefetchCallback(fetchSources);
  }, [fetchSources, addRefetchCallback]);

  useEffect(() => {
    if (!lastEvent) return;
    if (lastEvent.event === 'source.created') fetchSources();
  }, [lastEvent, fetchSources]);

  async function handleCreate(e) {
    e.preventDefault();
    setFormErr('');
    setSubmitting(true);
    try {
      await apiPost('/api/sources', token, {
        slug: slug.trim(),
        adapter,
        secretEnvVar: secretEnvVar.trim(),
        downstreamUrl: downstreamUrl.trim() || undefined,
      });
      addToast(`Source "${slug}" created successfully.`, 'success');
      setShowCreate(false);
      setSlug(''); setSecretEnvVar(''); setDownstreamUrl('');
      fetchSources();
    } catch (err) {
      setFormErr(err.friendlyMessage || err.message);
    } finally {
      setSubmitting(false);
    }
  }

  async function handleToggleDisabled(s) {
    const id = s._id || s.id;
    const isActive = s.active !== false && !s.disabled;
    try {
      await apiPatch(`/api/sources/${id}`, token, { active: !isActive });
      addToast(`Source "${s.slug}" ${isActive ? 'disabled' : 'enabled'}.`, 'info');
      fetchSources();
    } catch (err) {
      setError(`Failed to toggle: ${err.friendlyMessage || err.message}`);
    }
  }

  async function handleSaveEdit(id) {
    try {
      await apiPatch(`/api/sources/${id}`, token, { downstreamUrl: editUrl.trim() });
      setEditingId(null);
      addToast('Downstream URL updated.', 'success');
      fetchSources();
    } catch (err) {
      setError(`Update failed: ${err.friendlyMessage || err.message}`);
    }
  }

  async function handleDelete() {
    if (!deleteTarget) return;
    const id = deleteTarget._id || deleteTarget.id;
    const name = deleteTarget.slug;
    setDeleteTarget(null);
    try {
      await apiDel(`/api/sources/${id}`, token);
      addToast(`Source "${name}" deleted.`, 'info');
      fetchSources();
    } catch (err) {
      setError(`Delete failed: ${err.friendlyMessage || err.message}`);
    }
  }

  async function handleEndRotation() {
    if (!endRotationTarget) return;
    const id = endRotationTarget._id || endRotationTarget.id;
    const name = endRotationTarget.slug;
    setEndRotationTarget(null);
    try {
      await apiPost(`/api/sources/${id}/rotation/end`, token);
      addToast(`Rotation ended for "${name}".`, 'info');
      fetchSources();
    } catch (err) {
      setError(`Failed to end rotation: ${err.friendlyMessage || err.message}`);
    }
  }

  return (
    <div className="page page-enter" id="sources-page">
      <ToastContainer />
      <div className="flex-between" style={{ marginBottom: '0.5rem' }}>
        <div>
          <h1 className="page-title">Webhook Sources</h1>
          <p className="page-subtitle">
            Configure webhook providers, adapters, and downstream endpoints.{' '}
            <InfoTip label="What is a source?" tip="A source represents one webhook provider (e.g. Stripe, GitHub) with its own HMAC secret and ingest endpoint." />
          </p>
        </div>
        <button
          id="toggle-create-source-btn"
          className="btn btn-primary"
          onClick={() => setShowCreate(!showCreate)}
        >
          {showCreate ? 'Cancel' : '+ New Source'}
        </button>
      </div>

      {error && <div className="alert alert-danger" role="alert">{error}</div>}

      {showCreate && (
        <div className="card mb-4" id="create-source-card">
          <h2 className="card-title mb-2">Register New Webhook Source</h2>
          <form onSubmit={handleCreate}>
            <div className="grid-2 gap-4 mb-3">
              <div className="form-group">
                <label className="form-label" htmlFor="source-slug-input">Slug (identifier)</label>
                <input
                  id="source-slug-input"
                  className="form-input"
                  type="text"
                  placeholder="e.g. acme-payments"
                  value={slug}
                  onChange={(e) => setSlug(e.target.value)}
                  pattern="^[a-z0-9][a-z0-9-]{1,40}$"
                  title="2-41 lowercase alphanumeric or dashes"
                  required
                />
              </div>
              <div className="form-group">
                <label className="form-label" htmlFor="source-adapter-select">Adapter</label>
                <select
                  id="source-adapter-select"
                  className="form-input"
                  value={adapter}
                  onChange={(e) => setAdapter(e.target.value)}
                  required
                >
                  <option value="generic-hmac">generic-hmac (HMAC SHA256)</option>
                  <option value="github">github (GitHub Webhook HMAC)</option>
                </select>
              </div>
            </div>

            <div className="grid-2 gap-4 mb-3">
              <div className="form-group">
                <label className="form-label" htmlFor="source-secret-input">Secret Environment Variable</label>
                <input
                  id="source-secret-input"
                  className="form-input"
                  type="text"
                  placeholder="e.g. ACME_WEBHOOK_SECRET"
                  value={secretEnvVar}
                  onChange={(e) => setSecretEnvVar(e.target.value)}
                  pattern="^[A-Z][A-Z0-9_]{2,63}$"
                  title="Uppercase env var name e.g. STRIPE_SECRET"
                  required
                />
              </div>
              <div className="form-group">
                <label className="form-label" htmlFor="source-url-input">Downstream URL</label>
                <input
                  id="source-url-input"
                  className="form-input"
                  type="url"
                  placeholder="https://api.internal.corp/webhooks"
                  value={downstreamUrl}
                  onChange={(e) => setDownstreamUrl(e.target.value)}
                />
              </div>
            </div>

            {formErr && <div className="form-error mb-3" role="alert">{formErr}</div>}

            <button id="submit-source-btn" type="submit" className="btn btn-primary" disabled={submitting}>
              {submitting ? 'Registering…' : 'Register Source'}
            </button>
          </form>
        </div>
      )}

      {/* How to connect panel */}
      <div className="connect-panel card mb-4">
        <h3>How to connect a webhook provider</h3>
        <p style={{ marginBottom: '0.75rem', color: 'var(--text-muted)' }}>
          Point your provider's webhook delivery URL to:
        </p>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginBottom: '0.75rem' }}>
          <code style={{ background: 'var(--surface-2)', padding: '0.3rem 0.5rem', borderRadius: 'var(--radius-sm)', fontSize: '0.8rem' }}>
            POST /ingest/{'<slug>'}
          </code>
          <button
            className="btn btn-ghost btn-sm"
            onClick={() => copyToClipboard('/ingest/<slug>')}
            aria-label="Copy endpoint pattern"
          >
            Copy
          </button>
        </div>
        <div style={{ fontSize: '0.8rem' }}>
          <strong>Required headers by adapter:</strong>
          <ul style={{ marginTop: '0.4rem', paddingLeft: '1.25rem', lineHeight: 1.7 }}>
            <li>
              <code>generic-hmac</code>: signature → <code>{ADAPTER_HEADERS['generic-hmac'].sig}</code>, timestamp →{' '}
              <code>{ADAPTER_HEADERS['generic-hmac'].ts}</code>, delivery ID →{' '}
              <code>{ADAPTER_HEADERS['generic-hmac'].delivery}</code>
            </li>
            <li>
              GitHub adapter: signature → <code>{ADAPTER_HEADERS.github.sig}</code>, delivery ID →{' '}
              <code>{ADAPTER_HEADERS.github.delivery}</code> (optional event type →{' '}
              <code>{ADAPTER_HEADERS.github.eventType}</code>)
            </li>
          </ul>
          <p style={{ marginTop: '0.4rem', color: 'var(--text-muted)' }}>
            The secret is read from the environment variable you configured — it is never displayed here.
          </p>
        </div>
      </div>

      {/* 5-step secret rotation procedure panel */}
      <div className="connect-panel card mb-4" id="rotation-guide-panel">
        <h3>Secret rotation (5-step zero-downtime procedure)</h3>
        <ol style={{ marginTop: '0.4rem', paddingLeft: '1.25rem', lineHeight: 1.7, fontSize: '0.8rem', color: 'var(--text-muted)' }}>
          <li>Store the current secret under a separate previous environment variable (minimum 32 bytes) on the server.</li>
          <li>Replace the active secret environment variable with a newly generated 32+ byte secret and restart the API process.</li>
          <li>Start the overlap window (1–168 hours) via <code>POST /api/sources/:id/rotation</code> while your sender switches over.</li>
          <li>Monitor the rotation badge below until the previous secret is no longer being used by incoming deliveries.</li>
          <li>Let the overlap window expire or click <strong>End rotation</strong> to revoke the previous secret immediately, then remove it from your server environment.</li>
        </ol>
      </div>

      {loading ? (
        <Skeleton lines={4} />
      ) : sources.length === 0 ? (
        <EmptyState title="No sources registered yet." body="Register your first webhook source above to start receiving events." />
      ) : (
        <div className="table-responsive card">
          <table className="table" aria-label="Sources table">
            <thead>
              <tr>
                <th>Slug</th>
                <th>Adapter</th>
                <th>Secret Env</th>
                <th>Downstream URL</th>
                <th>Rotation</th>
                <th>Status</th>
                <th className="text-right">Actions</th>
              </tr>
            </thead>
            <tbody>
              {sources.map((s) => {
                const id = s._id || s.id;
                const isEditing = editingId === id;
                const isActive = s.active !== false && !s.disabled;
                const rot = s.rotation;
                const rotActive = Boolean(rot?.active && rot?.validUntil);
                return (
                  <tr key={id}>
                    <td className="font-semibold">{s.slug}</td>
                    <td><span className="badge">{s.adapter}</span></td>
                    <td><code>{s.secretEnvVar}</code></td>
                    <td>
                      {isEditing ? (
                        <div className="flex gap-2">
                          <input
                            type="url"
                            className="form-input form-input-sm"
                            value={editUrl}
                            onChange={(e) => setEditUrl(e.target.value)}
                          />
                          <button className="btn btn-primary btn-sm" onClick={() => handleSaveEdit(id)}>Save</button>
                          <button className="btn btn-ghost btn-sm" onClick={() => setEditingId(null)}>Cancel</button>
                        </div>
                      ) : (
                        <span className="text-xs text-muted">
                          {s.downstreamUrl || '—'}
                          <button
                            className="btn btn-ghost btn-sm ml-2"
                            onClick={() => { setEditingId(id); setEditUrl(s.downstreamUrl || ''); }}
                            aria-label={`Edit downstream URL for ${s.slug}`}
                          >
                            Edit
                          </button>
                        </span>
                      )}
                    </td>
                    <td>
                      {rotActive ? (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.25rem' }}>
                          <span className="badge badge-warning">
                            Rotation active until {formatDateTime(rot.validUntil)}
                          </span>
                          <span className="text-xs text-muted">
                            {rot.previousSecretLastUsedAt
                              ? `previous secret last used ${formatRelativeTime(rot.previousSecretLastUsedAt)}`
                              : 'not used yet'}
                          </span>
                          <button
                            className="btn btn-ghost btn-sm"
                            onClick={() => setEndRotationTarget(s)}
                          >
                            End rotation
                          </button>
                        </div>
                      ) : (
                        <span className="text-xs text-muted">Inactive</span>
                      )}
                    </td>
                    <td>
                      <span className={`badge ${isActive ? 'badge-success' : 'badge-danger'}`}>
                        {isActive ? 'Active' : 'Disabled'}
                      </span>
                    </td>
                    <td className="text-right">
                      <div className="flex gap-2 justify-end">
                        <button
                          className="btn btn-ghost btn-sm"
                          onClick={() => handleToggleDisabled(s)}
                        >
                          {isActive ? 'Disable' : 'Enable'}
                        </button>
                        <button
                          className="btn btn-danger btn-sm"
                          onClick={() => setDeleteTarget(s)}
                        >
                          Delete
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {endRotationTarget && (
        <ConfirmDialog
          title={`End rotation for "${endRotationTarget.slug}"?`}
          body="The previous secret will be rejected immediately. Any sender still signing with it will receive 401 SIGNATURE_INVALID."
          confirmLabel="Confirm end rotation"
          onConfirm={handleEndRotation}
          onCancel={() => setEndRotationTarget(null)}
        />
      )}

      {deleteTarget && (
        <ConfirmDialog
          title={`Delete source "${deleteTarget.slug}"?`}
          body="This will permanently remove the source and cannot be undone. Events already received will remain in the system."
          confirmLabel="Delete"
          onConfirm={handleDelete}
          onCancel={() => setDeleteTarget(null)}
        />
      )}
    </div>
  );
}
