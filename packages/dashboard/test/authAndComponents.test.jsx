// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import '../src/test-setup.js';
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import LoginPage from '../src/components/LoginPage.jsx';
import StatusBadge from '../src/components/StatusBadge.jsx';
import Layout from '../src/components/Layout.jsx';
import ErrorBoundary from '../src/components/ErrorBoundary.jsx';
import Sources, { ADAPTER_HEADERS } from '../src/pages/Sources.jsx';
import {
  SIG_HEADER as GENERIC_SIG_HEADER,
  TS_HEADER as GENERIC_TS_HEADER,
  DELIVERY_HEADER as GENERIC_DELIVERY_HEADER,
} from '../../api/src/adapters/generic-hmac.js';
import {
  SIG_HEADER as GITHUB_SIG_HEADER,
  DELIVERY_HEADER as GITHUB_DELIVERY_HEADER,
  EVENT_TYPE_HEADER as GITHUB_EVENT_TYPE_HEADER,
} from '../../api/src/adapters/github.js';
import Simulator from '../src/pages/Simulator.jsx';
import GuidedDemo from '../src/pages/GuidedDemo.jsx';
import { AuthProvider, useAuth } from '../src/context/AuthContext.jsx';
import { SseProvider } from '../src/context/SseContext.jsx';

vi.mock('../src/api/client.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    apiGet: vi.fn(),
    apiPost: vi.fn(),
    apiPatch: vi.fn(),
    apiDel: vi.fn(),
  };
});

import { apiGet, apiPost } from '../src/api/client.js';

describe('Dashboard Auth & UI Components (D43, D46)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
    localStorage.clear();
  });

  describe('LoginPage (D43)', () => {
    it('never writes token to localStorage', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ ok: true }),
      });

      render(
        <AuthProvider>
          <LoginPage />
        </AuthProvider>
      );

      const input = screen.getByLabelText(/Admin Token/i);
      const form = input.closest('form');

      fireEvent.change(input, { target: { value: 'secret-admin-token-xyz' } });
      fireEvent.submit(form);

      await waitFor(() => {
        expect(localStorage.getItem('hm_token')).toBeNull();
        expect(localStorage.getItem('token')).toBeNull();
      });
    });

    it('displays error on 401 invalid token', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 401,
        json: () => Promise.resolve({ error: 'UNAUTHORIZED' }),
      });

      render(
        <AuthProvider>
          <LoginPage />
        </AuthProvider>
      );

      const input = screen.getByLabelText(/Admin Token/i);
      const form = input.closest('form');

      fireEvent.change(input, { target: { value: 'wrong-token' } });
      fireEvent.submit(form);

      await waitFor(() => {
        expect(screen.getByRole('alert')).toHaveTextContent(/Invalid token/i);
      });
    });
  });

  describe('StatusBadge', () => {
    it('renders descriptive text label, not color only', () => {
      const { container } = render(<StatusBadge status="requeue_pending" />);
      expect(container.textContent).toBe('requeue pending');
      expect(screen.getByLabelText('Status: requeue pending')).toBeInTheDocument();
    });
  });

  describe('Layout Navigation Shell', () => {
    it('renders all required dashboard navigation links', () => {
      sessionStorage.setItem('hm_token', 'test-tok');
      render(
        <AuthProvider>
          <SseProvider>
            <MemoryRouter>
              <Layout />
            </MemoryRouter>
          </SseProvider>
        </AuthProvider>
      );

      expect(screen.getByText(/Overview/i)).toBeInTheDocument();
      expect(screen.getByText(/Live Feed/i)).toBeInTheDocument();
      expect(screen.getByText(/Quarantine/i)).toBeInTheDocument();
      expect(screen.getByText(/Proposals/i)).toBeInTheDocument();
      expect(screen.getByText(/Schemas/i)).toBeInTheDocument();
      expect(screen.getByText(/Sources/i)).toBeInTheDocument();
      expect(screen.getByText(/Status/i)).toBeInTheDocument();
      expect(screen.getByText(/Simulator/i)).toBeInTheDocument();
      expect(screen.getByText(/Guided Demo/i)).toBeInTheDocument();

      expect(screen.getByRole('link', { name: /Overview/i })).toHaveAttribute('href', '/');
      expect(screen.getByRole('link', { name: /Live Feed/i })).toHaveAttribute('href', '/feed');
      expect(screen.getByRole('link', { name: /Guided Demo/i })).toHaveAttribute('href', '/demo');
    });
  });

  describe('Sources page (D38, D46)', () => {
    it('loads and lists webhook sources without exposing secrets', async () => {
      sessionStorage.setItem('hm_token', 'test-tok');
      apiGet.mockResolvedValueOnce({
        sources: [
          {
            _id: 'src-1',
            slug: 'github-repo',
            adapter: 'github',
            secretEnvVar: 'GITHUB_WEBHOOK_SECRET',
            downstreamUrl: 'https://internal.corp/webhook',
            disabled: false,
          },
        ],
      });

      render(
        <AuthProvider>
          <SseProvider>
            <Sources />
          </SseProvider>
        </AuthProvider>
      );

      await waitFor(() => {
        expect(screen.getByText('github-repo')).toBeInTheDocument();
      });

      expect(screen.getByText('github')).toBeInTheDocument();
      expect(screen.queryByText('GITHUB_WEBHOOK_SECRET')).not.toBeInTheDocument();
      expect(screen.getByText('https://internal.corp/webhook')).toBeInTheDocument();
    });

    it('displays adapter header names matching generic-hmac and github adapter constants', async () => {
      sessionStorage.setItem('hm_token', 'test-tok');
      apiGet.mockResolvedValueOnce({ sources: [] });

      const { container } = render(
        <AuthProvider>
          <SseProvider>
            <Sources />
          </SseProvider>
        </AuthProvider>
      );

      await waitFor(() => {
        expect(screen.getByText(GENERIC_SIG_HEADER)).toBeInTheDocument();
      });

      expect(ADAPTER_HEADERS['generic-hmac']).toEqual({
        sig: GENERIC_SIG_HEADER,
        ts: GENERIC_TS_HEADER,
        delivery: GENERIC_DELIVERY_HEADER,
      });
      expect(ADAPTER_HEADERS.github).toEqual({
        sig: GITHUB_SIG_HEADER,
        delivery: GITHUB_DELIVERY_HEADER,
        eventType: GITHUB_EVENT_TYPE_HEADER,
      });

      expect(screen.getByText(GENERIC_TS_HEADER)).toBeInTheDocument();
      expect(screen.getByText(GENERIC_DELIVERY_HEADER)).toBeInTheDocument();
      expect(screen.getByText(GITHUB_SIG_HEADER)).toBeInTheDocument();
      expect(screen.getByText(GITHUB_DELIVERY_HEADER)).toBeInTheDocument();
      expect(screen.getByText(GITHUB_EVENT_TYPE_HEADER)).toBeInTheDocument();
      expect(container.textContent).not.toContain('x-hookmend-signature');
      expect(container.textContent).not.toContain('x-hookmend-timestamp');
    });

    it('renders active rotation badge, last-used text, 5-step procedure, and ends rotation after confirm', async () => {
      sessionStorage.setItem('hm_token', 'test-tok');
      const futureIso = new Date(Date.now() + 2 * 3600_000).toISOString();
      const usedIso = new Date(Date.now() - 5 * 60_000).toISOString();
      apiGet.mockResolvedValue([
        {
          _id: 'src-rot-1',
          slug: 'rot-active-src',
          adapter: 'generic-hmac',
          downstreamUrl: 'https://internal.corp/webhook',
          active: true,
          rotation: {
            active: true,
            validUntil: futureIso,
            previousSecretLastUsedAt: usedIso,
          },
          // Accidental leak check: must never render
          previousSecretEnvVar: 'LEAKED_PREV_ENV_NAME',
        },
        {
          _id: 'src-rot-2',
          slug: 'rot-unused-src',
          adapter: 'github',
          downstreamUrl: 'https://internal.corp/gh',
          active: true,
          rotation: {
            active: true,
            validUntil: futureIso,
            previousSecretLastUsedAt: null,
          },
        },
      ]);
      apiPost.mockResolvedValueOnce({
        _id: 'src-rot-1',
        slug: 'rot-active-src',
        rotation: { active: false, validUntil: null, previousSecretLastUsedAt: null },
      });

      const { container } = render(
        <AuthProvider>
          <SseProvider>
            <Sources />
          </SseProvider>
        </AuthProvider>
      );

      await waitFor(() => {
        expect(screen.getAllByText(/Rotation active until/i).length).toBe(2);
      });
      expect(screen.getByText(/previous secret last used/i)).toBeInTheDocument();
      expect(screen.getByText(/not used yet/i)).toBeInTheDocument();
      expect(screen.getByText(/5-step/i)).toBeInTheDocument();
      expect(container.textContent).not.toContain('LEAKED_PREV_ENV_NAME');

      // Trigger End rotation -> ConfirmDialog -> POST /api/sources/:id/rotation/end
      const endButtons = screen.getAllByRole('button', { name: /End rotation/i });
      fireEvent.click(endButtons[0]);

      const confirmBtn = await screen.findByRole('button', { name: /^Confirm end rotation$/i });
      fireEvent.click(confirmBtn);

      await waitFor(() => {
        expect(apiPost).toHaveBeenCalledWith(
          '/api/sources/src-rot-1/rotation/end',
          'test-tok'
        );
      });
    });
  });

  describe('Simulator page (D41, D46)', () => {
    it('dispatches synthetic webhooks matching the POST /api/simulate request/response contract', async () => {
      sessionStorage.setItem('hm_token', 'test-tok');
      apiGet.mockResolvedValueOnce({
        sources: [
          { _id: 'src-gh-1', slug: 'github-main', adapter: 'github' },
          { _id: 'src-sim-1', slug: 'sim-payments', adapter: 'generic-hmac' },
        ],
      });

      apiPost.mockResolvedValueOnce({
        sent: 1,
        accepted: 1,
        deduplicated: 0,
        statuses: { 200: 1 },
      });

      render(
        <AuthProvider>
          <SseProvider>
            <Simulator />
          </SseProvider>
        </AuthProvider>
      );

      await waitFor(() => {
        expect(screen.getByText(/sim-payments/)).toBeInTheDocument();
      });

      const button = screen.getByRole('button', { name: /Dispatch Synthetic Webhook/i });
      fireEvent.click(button);

      await waitFor(() => {
        expect(apiPost).toHaveBeenCalledWith(
          '/api/simulate',
          'test-tok',
          {
            sourceSlug: 'sim-payments',
            drift: 'add_currency',
            count: 1,
            duplicates: 0,
          }
        );
        expect(screen.getByText('1/1')).toBeInTheDocument();
        expect(screen.getByText('HTTP 200 × 1')).toBeInTheDocument();
      });
    });
  });

  describe('GuidedDemo page (D41, D46)', () => {
    it('dispatches payment presets matching POST /api/simulate contract and updates Recent Transfers', async () => {
      sessionStorage.setItem('hm_token', 'test-tok');
      apiGet.mockImplementation((url) => {
        if (url.startsWith('/api/sources')) {
          return Promise.resolve({
            sources: [
              { _id: 'src-gh-1', slug: 'github-main', adapter: 'github' },
              { _id: 'src-sim-1', slug: 'sim-payments', adapter: 'generic-hmac' },
            ],
          });
        }
        return Promise.resolve({ items: [] });
      });

      apiPost
        .mockResolvedValueOnce({ sent: 1, accepted: 1, deduplicated: 0, statuses: { 200: 1 } })
        .mockResolvedValueOnce({ sent: 1, accepted: 1, deduplicated: 0, statuses: { 200: 1 } });

      render(
        <AuthProvider>
          <SseProvider>
            <MemoryRouter>
              <GuidedDemo />
            </MemoryRouter>
          </SseProvider>
        </AuthProvider>
      );

      await waitFor(() => {
        expect(screen.getByText(/Aarav Sharma \(Verified Bank\)/i)).toBeInTheDocument();
      });

      // Select Aarav Sharma (drift: none) + ₹5,000 and send payment
      fireEvent.click(screen.getByRole('button', { name: /Aarav Sharma/i }));
      fireEvent.click(screen.getByRole('button', { name: '₹5,000' }));
      fireEvent.click(screen.getByRole('button', { name: /Send Payment/i }));

      await waitFor(() => {
        expect(apiPost).toHaveBeenNthCalledWith(1, '/api/simulate', 'test-tok', {
          sourceSlug: 'sim-payments',
          drift: 'none',
          count: 1,
          duplicates: 0,
        });
        expect(screen.getByText(/1\/1 accepted \(HTTP 200 × 1\)/i)).toBeInTheDocument();
      });

      // Select Maya Lin (drift: add_currency) and send payment
      fireEvent.click(screen.getByRole('button', { name: /Maya Lin/i }));
      fireEvent.click(screen.getByRole('button', { name: /Send Payment/i }));

      await waitFor(() => {
        expect(apiPost).toHaveBeenNthCalledWith(2, '/api/simulate', 'test-tok', {
          sourceSlug: 'sim-payments',
          drift: 'add_currency',
          count: 1,
          duplicates: 0,
        });
        expect(screen.getByText(/Recent Transfers \(2\)/i)).toBeInTheDocument();
      });
    });

    it('renders Gemini AI analysis, structural diff, replay summary, and approves/rejects proposals', async () => {
      sessionStorage.setItem('hm_token', 'test-tok');
      apiGet.mockImplementation((url) => {
        if (url.startsWith('/api/sources')) {
          return Promise.resolve({
            sources: [{ _id: 'src-sim-1', slug: 'sim-payments', adapter: 'generic-hmac' }],
          });
        }
        if (url.startsWith('/api/proposals')) {
          return Promise.resolve({
            items: [
              {
                _id: 'prop-demo-1',
                sourceId: 'src-sim-1',
                eventType: 'payment.created',
                driftFingerprint: 'fp-demo-utr',
                status: 'pending_review',
                baseSchemaVersion: 1,
                aiUsed: true,
                aiConfidence: 0.94,
                aiRationale: 'Bank added optional currency string and omitted required utr.',
                breakingChanges: [{ path: '/utr', kind: 'required_field_removed' }],
                diff: {
                  added: ['/currency'],
                  removed: ['/utr'],
                  typeChanged: [],
                },
                replayResults: { passed: 2, failed: 0, total: 2 },
                proposedSchema: { type: 'object', properties: { currency: { type: 'string' } } },
              },
            ],
          });
        }
        return Promise.resolve({ items: [] });
      });

      apiPost.mockResolvedValue({ ok: true, newSchemaVersion: 2, requeuedEvents: 2 });

      render(
        <AuthProvider>
          <SseProvider>
            <MemoryRouter>
              <GuidedDemo />
            </MemoryRouter>
          </SseProvider>
        </AuthProvider>
      );

      await waitFor(() => {
        expect(screen.getByText('Gemini AI')).toBeInTheDocument();
      });

      expect(screen.getByText('94% confidence')).toBeInTheDocument();
      expect(screen.getByText(/Bank added optional currency string/i)).toBeInTheDocument();
      expect(screen.getByText(/Tested against 2\/2 stuck payments in memory/i)).toBeInTheDocument();
      expect(screen.getByText('/currency')).toBeInTheDocument();
      expect(screen.getByText('/utr')).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: /Approve Fix & Redeliver Payment/i }));
      expect(screen.getByRole('dialog')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: /^Approve Fix & Redeliver$/i }));

      await waitFor(() => {
        expect(apiPost).toHaveBeenCalledWith('/api/proposals/prop-demo-1/approve', 'test-tok', {
          currentSchemaVersion: 1,
          allowPartial: false,
        });
        expect(screen.getByText(/Payment Redelivered/i)).toBeInTheDocument();
      });
    });

    it('renders Deterministic Baseline fallback, supports Reject Proposal, and surfaces 404 simulator setup hint', async () => {
      sessionStorage.setItem('hm_token', 'test-tok');
      apiGet.mockImplementation((url) => {
        if (url.startsWith('/api/sources')) {
          return Promise.resolve({
            sources: [{ _id: 'src-sim-1', slug: 'sim-payments', adapter: 'generic-hmac' }],
          });
        }
        if (url.startsWith('/api/proposals')) {
          return Promise.resolve({
            items: [
              {
                _id: 'prop-demo-2',
                sourceId: 'src-sim-1',
                eventType: 'payment.created',
                driftFingerprint: 'fp-demo-type',
                status: 'pending_review',
                baseSchemaVersion: 1,
                aiUsed: false,
                aiFailureReason: 'AI_DISABLED',
                replay: { passed: 1, failed: 0, total: 1 },
                proposedSchema: { type: 'object', properties: { amount: { type: ['integer', 'string'] } } },
              },
            ],
          });
        }
        return Promise.resolve({ items: [] });
      });

      apiPost.mockResolvedValueOnce({ ok: true });

      render(
        <AuthProvider>
          <SseProvider>
            <MemoryRouter>
              <GuidedDemo />
            </MemoryRouter>
          </SseProvider>
        </AuthProvider>
      );

      await waitFor(() => {
        expect(screen.getByText('Deterministic Baseline')).toBeInTheDocument();
      });

      expect(screen.getByText('AI_DISABLED')).toBeInTheDocument();
      expect(screen.getByText(/Tested against 1\/1 stuck payment in memory/i)).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: /Reject Proposal/i }));
      await waitFor(() => {
        expect(apiPost).toHaveBeenCalledWith('/api/proposals/prop-demo-2/reject', 'test-tok', {});
        expect(screen.getByRole('heading', { name: /Proposal Rejected/i })).toBeInTheDocument();
      });

      apiPost.mockRejectedValueOnce(Object.assign(new Error('HTTP 404'), { status: 404, code: 'NOT_FOUND' }));
      fireEvent.click(screen.getByRole('button', { name: /Send Payment/i }));
      await waitFor(() => {
        expect(screen.getByRole('alert')).toHaveTextContent(/Simulator API not enabled/i);
      });
    });

    it('wires empty-sources Go to Sources button to navigate to /sources', async () => {
      sessionStorage.setItem('hm_token', 'test-tok');
      apiGet.mockImplementation((url) => {
        if (url.startsWith('/api/sources')) return Promise.resolve({ sources: [] });
        return Promise.resolve({ items: [] });
      });

      const { Routes, Route } = await import('react-router-dom');
      render(
        <AuthProvider>
          <SseProvider>
            <MemoryRouter initialEntries={['/demo']}>
              <Routes>
                <Route path="/demo" element={<GuidedDemo />} />
                <Route path="/sources" element={<div>Sources Page Destination</div>} />
              </Routes>
            </MemoryRouter>
          </SseProvider>
        </AuthProvider>
      );

      await waitFor(() => {
        expect(screen.getByRole('button', { name: /Go to Sources/i })).toBeInTheDocument();
      });

      fireEvent.click(screen.getByRole('button', { name: /Go to Sources/i }));
      expect(screen.getByText('Sources Page Destination')).toBeInTheDocument();
    });
  });

  describe('ErrorBoundary component', () => {
    it('catches render error and displays readable page error message with try again button', () => {
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => { });
      function CrashingChild() {
        throw new Error('Test crash in Proposals page');
      }

      render(
        <ErrorBoundary pageName="Proposals">
          <CrashingChild />
        </ErrorBoundary>
      );

      expect(screen.getByRole('alert')).toBeInTheDocument();
      expect(screen.getByText(/Proposals encountered an error/i)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /Try again/i })).toBeInTheDocument();
      consoleSpy.mockRestore();
    });
  });
});

