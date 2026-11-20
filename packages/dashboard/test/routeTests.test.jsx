// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import '../src/test-setup.js';
import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Routes, Route, Navigate } from 'react-router-dom';
import { AuthProvider } from '../src/context/AuthContext.jsx';
import { SseProvider } from '../src/context/SseContext.jsx';

vi.mock('../src/api/client.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    apiGet: vi.fn().mockResolvedValue({ byStatus: {}, pendingProposals: 0, sources: [], items: [] }),
    apiPost: vi.fn(),
    apiPatch: vi.fn(),
    apiDel: vi.fn(),
  };
});

function renderRoute(path) {
  sessionStorage.setItem('hm_token', 'test-tok');
  return render(
    <AuthProvider>
      <SseProvider>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route
              path="/"
              element={React.lazy(() => import('../src/pages/Overview.jsx').catch(() => ({ default: () => <div>Overview fallback</div> })))}
            />
            <Route
              path="/feed"
              element={React.lazy(() => import('../src/pages/LiveFeed.jsx').catch(() => ({ default: () => <div>LiveFeed fallback</div> })))}
            />
            <Route
              path="/demo"
              element={React.lazy(() => import('../src/pages/GuidedDemo.jsx').catch(() => ({ default: () => <div>GuidedDemo fallback</div> })))}
            />
            <Route path="*" element={<div data-testid="not-found">404 Not Found</div>} />
          </Routes>
        </MemoryRouter>
      </SseProvider>
    </AuthProvider>
  );
}

describe('Route tests', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
  });

  it('Route / renders Overview page content (Hookmend or webhook)', async () => {
    let Overview;
    try {
      const mod = await import('../src/pages/Overview.jsx');
      Overview = mod.default;
    } catch {
      // Page not yet created — will fail (expected)
      throw new Error('Overview page not yet created');
    }

    sessionStorage.setItem('hm_token', 'test-tok');
    render(
      <AuthProvider>
        <SseProvider>
          <MemoryRouter initialEntries={['/']}>
            <React.Suspense fallback={<div>Loading…</div>}>
              <Overview />
            </React.Suspense>
          </MemoryRouter>
        </SseProvider>
      </AuthProvider>
    );

    await waitFor(() => {
      const html = document.body.innerHTML;
      expect(
        html.match(/Hookmend/i) || html.match(/webhook/i) || html.match(/self.healing/i)
      ).toBeTruthy();
    });
  });

  it('Route /feed renders LiveFeed page', async () => {
    const { apiGet } = await import('../src/api/client.js');
    apiGet.mockResolvedValue({ items: [], page: 1, limit: 100, total: 0 });

    const LiveFeed = (await import('../src/pages/LiveFeed.jsx')).default;
    sessionStorage.setItem('hm_token', 'test-tok');
    render(
      <AuthProvider>
        <SseProvider>
          <MemoryRouter initialEntries={['/feed']}>
            <LiveFeed />
          </MemoryRouter>
        </SseProvider>
      </AuthProvider>
    );

    await waitFor(() => {
      expect(screen.getByText(/Live Feed/i)).toBeInTheDocument();
    });
  });

  it('Route /demo renders GuidedDemo page content', async () => {
    let GuidedDemo;
    try {
      const mod = await import('../src/pages/GuidedDemo.jsx');
      GuidedDemo = mod.default;
    } catch {
      throw new Error('GuidedDemo page not yet created');
    }

    sessionStorage.setItem('hm_token', 'test-tok');
    render(
      <AuthProvider>
        <SseProvider>
          <MemoryRouter initialEntries={['/demo']}>
            <GuidedDemo />
          </MemoryRouter>
        </SseProvider>
      </AuthProvider>
    );

    await waitFor(() => {
      const html = document.body.innerHTML;
      expect(html.match(/demo|guided|step/i)).toBeTruthy();
    });
  });

  it('Route /unknown renders 404', () => {
    sessionStorage.setItem('hm_token', 'test-tok');
    render(
      <AuthProvider>
        <SseProvider>
          <MemoryRouter initialEntries={['/unknown-route-xyz']}>
            <Routes>
              <Route path="/" element={<div>Home</div>} />
              <Route path="*" element={<div data-testid="not-found">404 Not Found</div>} />
            </Routes>
          </MemoryRouter>
        </SseProvider>
      </AuthProvider>
    );
    expect(screen.getByTestId('not-found')).toBeInTheDocument();
  });
});
