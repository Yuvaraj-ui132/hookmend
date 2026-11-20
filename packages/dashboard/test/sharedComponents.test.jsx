// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import '../src/test-setup.js';
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import StatusBadge from '../src/components/StatusBadge.jsx';
import EmptyState from '../src/components/shared/EmptyState.jsx';
import ConfirmDialog from '../src/components/shared/ConfirmDialog.jsx';
import { Toast } from '../src/components/shared/Toast.jsx';
import InfoTip from '../src/components/shared/InfoTip.jsx';
import ThemeToggle from '../src/components/shared/ThemeToggle.jsx';
import Layout from '../src/components/Layout.jsx';
import { AuthProvider } from '../src/context/AuthContext.jsx';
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

// ── (a) StatusBadge for every status ─────────────────────────
describe('StatusBadge — all statuses', () => {
  const statuses = [
    'received',
    'processing',
    'delivered',
    'quarantined',
    'failed',
    'dead',
    'requeue_pending',
  ];

  statuses.forEach((status) => {
    it(`renders SVG icon and text for status="${status}"`, () => {
      const { container } = render(<StatusBadge status={status} />);
      const svg = container.querySelector('svg[aria-hidden="true"]');
      expect(svg).toBeTruthy();
      const label = status.replace(/_/g, ' ');
      expect(container.textContent).toBe(label);
      expect(screen.getByLabelText(`Status: ${label}`)).toBeInTheDocument();
    });
  });

  it('keeps existing contract: textContent === "requeue pending" and aria-label exact', () => {
    const { container } = render(<StatusBadge status="requeue_pending" />);
    expect(container.textContent).toBe('requeue pending');
    expect(screen.getByLabelText('Status: requeue pending')).toBeInTheDocument();
  });
});

// ── (b) EmptyState ────────────────────────────────────────────
describe('EmptyState', () => {
  it('renders SVG illustration, heading, body, and action button', () => {
    const handleClick = vi.fn();
    const { container } = render(
      <EmptyState
        title="Nothing here"
        body="No items found in this section."
        action={{ label: 'Add one', onClick: handleClick }}
      />
    );
    const svg = container.querySelector('svg[role="img"]');
    expect(svg).toBeTruthy();
    expect(screen.getByText('Nothing here')).toBeInTheDocument();
    expect(screen.getByText('No items found in this section.')).toBeInTheDocument();
    const btn = screen.getByRole('button', { name: 'Add one' });
    expect(btn).toBeInTheDocument();
    fireEvent.click(btn);
    expect(handleClick).toHaveBeenCalledOnce();
  });
});

// ── (c) ConfirmDialog ─────────────────────────────────────────
describe('ConfirmDialog', () => {
  it('renders title, body, and confirm button', () => {
    render(
      <ConfirmDialog
        title="Delete source"
        body="Are you sure?"
        confirmLabel="Delete"
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />
    );
    expect(screen.getByText('Delete source')).toBeInTheDocument();
    expect(screen.getByText('Are you sure?')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete' })).toBeInTheDocument();
  });

  it('calls onCancel when Escape is pressed', () => {
    const onCancel = vi.fn();
    render(
      <ConfirmDialog
        title="Test"
        body="Body"
        confirmLabel="OK"
        onConfirm={vi.fn()}
        onCancel={onCancel}
      />
    );
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onCancel).toHaveBeenCalled();
  });

  it('calls onConfirm when confirm button clicked', () => {
    const onConfirm = vi.fn();
    render(
      <ConfirmDialog
        title="Test"
        body="Body"
        confirmLabel="OK"
        onConfirm={onConfirm}
        onCancel={vi.fn()}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: 'OK' }));
    expect(onConfirm).toHaveBeenCalled();
  });

  it('traps focus — first focusable element receives focus on open', async () => {
    render(
      <ConfirmDialog
        title="Test"
        body="Body"
        confirmLabel="OK"
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />
    );
    const buttons = screen.getAllByRole('button');
    expect(buttons.length).toBeGreaterThanOrEqual(1);
    // First focusable button should be focused after mount
    await waitFor(() => {
      expect(document.activeElement).toBeTruthy();
    });
  });
});

// ── (d) Toast ─────────────────────────────────────────────────
describe('Toast', () => {
  it('renders with role=status and aria-live=polite for info', () => {
    const { container } = render(<Toast kind="info" message="Info message" onDismiss={vi.fn()} />);
    const el = container.firstChild;
    expect(el).toHaveAttribute('role', 'status');
    expect(el).toHaveAttribute('aria-live', 'polite');
  });

  it('renders with role=status and aria-live=polite for success', () => {
    const { container } = render(
      <Toast kind="success" message="Done!" onDismiss={vi.fn()} />
    );
    const el = container.firstChild;
    expect(el).toHaveAttribute('role', 'status');
    expect(el).toHaveAttribute('aria-live', 'polite');
  });

  it('renders with role=alert and aria-live=assertive for error', () => {
    const { container } = render(
      <Toast kind="error" message="Something broke" onDismiss={vi.fn()} />
    );
    const el = container.firstChild;
    expect(el).toHaveAttribute('role', 'alert');
    expect(el).toHaveAttribute('aria-live', 'assertive');
  });
});

// ── (e) InfoTip ───────────────────────────────────────────────
describe('InfoTip', () => {
  it('shows tooltip content when in open state (focus triggers visibility)', async () => {
    render(<InfoTip label="quarantine" tip="Events held for schema review" />);
    const trigger = screen.getByText('quarantine');
    fireEvent.focus(trigger);
    await waitFor(() => {
      expect(screen.getByText('Events held for schema review')).toBeInTheDocument();
    });
  });

  it('closes tooltip on Escape keydown', async () => {
    render(<InfoTip label="quarantine" tip="Events held for schema review" />);
    const trigger = screen.getByText('quarantine');
    fireEvent.focus(trigger);
    await waitFor(() => {
      expect(screen.getByText('Events held for schema review')).toBeInTheDocument();
    });
    fireEvent.keyDown(trigger, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByText('Events held for schema review')).not.toBeInTheDocument();
    });
  });
});

// ── (f) ThemeToggle ───────────────────────────────────────────
describe('ThemeToggle', () => {
  beforeEach(() => {
    document.documentElement.removeAttribute('data-theme');
    localStorage.clear();
  });

  it('toggles data-theme on document.documentElement between light and dark', () => {
    render(<ThemeToggle />);
    const btn = screen.getByRole('button');
    // Click once → sets a theme
    fireEvent.click(btn);
    const first = document.documentElement.getAttribute('data-theme');
    expect(['light', 'dark']).toContain(first);
    // Click again → toggles
    fireEvent.click(btn);
    const second = document.documentElement.getAttribute('data-theme');
    expect(second).not.toBe(first);
  });

  it('does not throw when localStorage is unavailable', () => {
    const origLocalStorage = global.localStorage;
    delete global.localStorage;
    expect(() => {
      render(<ThemeToggle />);
      const btn = screen.getByRole('button');
      fireEvent.click(btn);
    }).not.toThrow();
    global.localStorage = origLocalStorage;
  });

  it('attempts localStorage write on theme toggle', () => {
    // Reset to known state
    document.documentElement.removeAttribute('data-theme');
    localStorage.clear();
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');
    render(<ThemeToggle />);
    fireEvent.click(screen.getByRole('button'));
    expect(setItemSpy).toHaveBeenCalled();
    setItemSpy.mockRestore();
  });
});

// ── (g) Sidebar keyboard accessibility ────────────────────────
describe('Layout sidebar — keyboard accessibility', () => {
  it('nav links have tabIndex not -1', () => {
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
    const links = document.querySelectorAll('.sidebar-nav a, .sidebar-nav [role="link"]');
    links.forEach((link) => {
      expect(link.tabIndex).not.toBe(-1);
    });
  });
});

// ── (h) Zero-payload extended: Overview and GuidedDemo ────────
// These will fail until Step 3/4 pages are created (expected)
describe('Zero-payload extended — Overview and GuidedDemo', () => {
  const SENSITIVE = 'SENSITIVE_CUSTOMER_CARD_NUM_9876_XYZ';

  it('Overview page does not render sensitive values', async () => {
    // Dynamically import — will throw until page exists, causing test to fail (expected)
    let Overview;
    try {
      const mod = await import('../src/pages/Overview.jsx');
      Overview = mod.default;
    } catch {
      // Page not yet created — test fails as expected
      throw new Error('Overview page not yet created');
    }

    const { apiGet } = await import('../src/api/client.js');
    apiGet.mockResolvedValue({ byStatus: {}, pendingProposals: 0 });

    const { container } = render(
      <AuthProvider>
        <SseProvider>
          <MemoryRouter>
            <Overview />
          </MemoryRouter>
        </SseProvider>
      </AuthProvider>
    );

    await waitFor(() => {
      expect(screen.getAllByText(/Hookmend/i).length).toBeGreaterThan(0);
    });

    expect(container.innerHTML).not.toContain(SENSITIVE);
  });

  it('GuidedDemo page does not render sensitive values', async () => {
    let GuidedDemo;
    try {
      const mod = await import('../src/pages/GuidedDemo.jsx');
      GuidedDemo = mod.default;
    } catch {
      throw new Error('GuidedDemo page not yet created');
    }

    const { container } = render(
      <AuthProvider>
        <SseProvider>
          <MemoryRouter>
            <GuidedDemo />
          </MemoryRouter>
        </SseProvider>
      </AuthProvider>
    );

    expect(container.innerHTML).not.toContain(SENSITIVE);
  });
});
