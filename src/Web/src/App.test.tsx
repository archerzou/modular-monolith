import * as oidc from './oidc';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from './App';
import { ADMIN_SESSION, installFetchMock, jsonResponse, SESSION_KEY } from './test/workspace';

const boot = async () => {
  render(<App />);
  await screen.findByRole('heading', { name: 'Warehouse overview' });
};
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
function visit(fragment: string) {
  act(() => {
    window.history.replaceState(null, '', '#' + fragment);
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });
}
beforeEach(() => {
  localStorage.clear();
  window.history.replaceState(null, '', '/');
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('workspace account and navigation', () => {
  it('opens the seeded workspace, restores a saved account, and supports mobile navigation', async () => {
    const requests = installFetchMock();
    localStorage.setItem(SESSION_KEY, JSON.stringify(ADMIN_SESSION));
    await boot();
    expect(requests.mock.calls.some(([url]) => url === '/api/users/login')).toBe(false);
    click('Open navigation');
    click('Close menu');
    click('Open navigation');
    click('Close navigation');
    fireEvent.click(screen.getByRole('link', { name: 'Skip to content' }));
    expect(screen.getByRole('main')).toHaveFocus();
    click('Refresh workspace');
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Refresh workspace' })).toBeEnabled()
    );
    fireEvent.click(screen.getByRole('button', { name: /Elena Vance/ }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('switches sample accounts, signs out, and reports login errors without losing form values', async () => {
    let fail = false;
    const requests = installFetchMock((url) =>
      url === '/api/users/login' && fail
        ? jsonResponse({ detail: 'Incorrect credentials' }, 400)
        : undefined
    );
    localStorage.setItem(SESSION_KEY, '{');
    await boot();
    expect(JSON.parse(localStorage.getItem(SESSION_KEY)!)).toEqual(ADMIN_SESSION);
    fireEvent.click(screen.getByRole('button', { name: /Elena Vance/ }));
    fireEvent.click(screen.getByText('Sample accounts'));
    fireEvent.change(screen.getByLabelText('Account'), { target: { value: 'warehouse@example.com' } });
    click('Switch account');
    await screen.findByRole('button', { name: /Marcus Cole/ });
    fireEvent.click(screen.getByRole('button', { name: /Marcus Cole/ }));
    click('Sign out');
    await screen.findByRole('button', { name: /Guest/ });
    expect(screen.queryByRole('link', { name: 'Purchase orders' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Guest/ }));
    const dialog = within(screen.getByRole('dialog'));
    fireEvent.change(dialog.getByLabelText('Email'), { target: { value: ADMIN_SESSION.email } });
    fireEvent.change(dialog.getByLabelText('Password'), { target: { value: 'EnteredPassword' } });
    fail = true;
    click('Sign in');
    expect(await screen.findByRole('alert')).toHaveTextContent('Incorrect credentials');
    fail = false;
    click('Sign in');
    await screen.findByRole('button', { name: /Elena Vance/ });
    expect(requests.mock.calls.filter(([url]) => url === '/api/users/login')).toHaveLength(4);
  });

  it('opens public stock when no sample login is available and retries failed reads', async () => {
    let unavailable = true;
    installFetchMock((url) => {
      if (
        url === '/api/system/demo-personas' ||
        url === '/api/system/architecture' ||
        (unavailable && url.startsWith('/api/inventory/stock'))
      )
        return jsonResponse({}, 503);
      return undefined;
    });
    visit('purchasing');
    render(<App />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load stock');
    unavailable = false;
    click('Retry');
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(screen.getByText('Tensor GPU Rack')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Guest/ }));
    click('Close dialog');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('opens as a guest unless automatic demo sign-in was explicitly enabled', async () => {
    vi.stubEnv('VITE_DEMO_AUTO_LOGIN', '');
    const requests = installFetchMock();
    await boot();
    expect(screen.getByRole('button', { name: /Guest/ })).toBeVisible();
    expect(requests.mock.calls.some(([url]) => url === '/api/users/login')).toBe(false);
  });

  it('uses the hosted OIDC flow without a password form or automatic persona login', async () => {
    const start = vi.spyOn(oidc, 'beginSignIn').mockResolvedValue();
    const requests = installFetchMock(url => url === '/api/system/architecture'
      ? jsonResponse({ authentication: { mode: 'Oidc', oidcAuthority: 'https://issuer.test' } }) : undefined);
    try {
      await boot();
      fireEvent.click(screen.getByRole('button', { name: /Guest/ }));
      expect(screen.queryByLabelText('Password')).toBeNull();
      expect(screen.queryByText('Sample accounts')).toBeNull();
      click('Sign in');
      await waitFor(() => expect(start).toHaveBeenCalledWith('https://issuer.test'));
      expect(requests.mock.calls.some(([url]) => url === '/api/users/login')).toBe(false);
    } finally {
      start.mockRestore();
    }
  });

  it('finishes a hosted callback once and loads the signed-in account from the API', async () => {
    const finish = vi.spyOn(oidc, 'completeSignIn').mockResolvedValue('hosted-access');
    window.history.replaceState(null, '', '/?code=one-use&state=transaction');
    installFetchMock(url => url === '/api/system/architecture'
      ? jsonResponse({ authentication: { mode: 'Oidc', oidcAuthority: 'https://issuer.test' } })
      : url === '/api/users/me' ? jsonResponse({ ...ADMIN_SESSION, id: ADMIN_SESSION.userId }) : undefined);
    try {
      await boot();
      expect(await screen.findByRole('button', { name: /Elena Vance/ })).toBeVisible();
      expect(JSON.parse(localStorage.getItem(SESSION_KEY)!).accessToken).toBe('hosted-access');
      expect(window.location.search).toBe('');
      expect(finish).toHaveBeenCalledTimes(1);
    } finally {
      finish.mockRestore();
    }
  });
});

describe('event delivery and recovery', () => {
  it('loads the catalog on demand and follows its continuation pages', async () => {
    const requests = installFetchMock((url) => {
      if (!url.startsWith('/api/catalog/products?')) return undefined;
      const page = new URL(url, 'http://localhost').searchParams.get('page');
      return jsonResponse({
        page: Number(page),
        hasNextPage: page === '1',
        items: [
          {
            id: 'product-' + page,
            sku: 'NET-' + page,
            name: 'Switch ' + page,
            categoryName: 'Network',
            unitPrice: 10,
            currency: 'USD',
            status: 'Active'
          }
        ]
      });
    });
    await boot();
    expect(
      requests.mock.calls.some(([url]) => String(url).startsWith('/api/catalog/products'))
    ).toBe(false);
    visit('catalog');
    expect(await screen.findByText('Switch 1')).toBeVisible();
    expect(screen.getByText('Switch 2')).toBeVisible();
  });
  it('shows readiness, replays a dead letter and recovers from a failed diagnostics read', async () => {
    let unavailable = false;
    let dead = true;
    localStorage.setItem(SESSION_KEY, JSON.stringify(ADMIN_SESSION));
    const requests = installFetchMock((url) => {
      if (url === '/ready' && unavailable)
        return jsonResponse({ detail: 'Readiness unavailable' }, 503);
      if (url === '/api/system/architecture')
        return jsonResponse({
          runtime: 'dotnet',
          messagingTransport: 'Channels',
          eventBus: {
            subscriptions: [
              {
                subscriptionName: 'inventory.order-placed',
                topicName: 'order-placed',
                pendingMessages: 1,
                deliveredCount: 3,
                retriedCount: 1,
                deadLetteredCount: 1
              }
            ],
            deadLetters: dead
              ? [{ id: 'evt-1', subscriptionName: 'shipments', errorMessage: 'Handler failed' }]
              : []
          }
        });
      if (url.endsWith('/replay')) {
        dead = false;
        return jsonResponse(null, 204);
      }
      return undefined;
    });
    await boot();
    visit('system');
    await screen.findByText('inventory.order-placed');
    click('Replay message');
    await screen.findByText('No messages awaiting replay.');
    expect(
      requests.mock.calls.some(
        ([url, init]) => String(url).endsWith('evt-1/replay') && init?.method === 'POST'
      )
    ).toBe(true);
    click('Dismiss notification');
    unavailable = true;
    click('Refresh diagnostics');
    await screen.findByText('Readiness unavailable');
    unavailable = false;
    click('Refresh diagnostics');
    await waitFor(() => expect(screen.queryByText('Readiness unavailable')).toBeNull());
  });

  it('runs a single-unit allocation test only from the seeded diagnostics view', async () => {
    let poll = 0;
    let created = 0;
    installFetchMock((url, init) => {
      if (url === '/api/inventory/stock/prod-new-1')
        return jsonResponse(
          {
            id: 'stock',
            productId: 'prod-new-1',
            sku: 'RACE-SKU',
            productName: 'Allocation test',
            quantityOnHand: 1,
            quantityReserved: 0,
            availableQuantity: 1,
            isLowStock: true
          }
        );
      if (url === '/api/orders' && init?.method === 'POST')
        return jsonResponse({ orderId: String(++created) }, 201);
      if (/^\/api\/orders\/\d+$/.test(url)) {
        const id = url.split('/').pop();
        return jsonResponse({
          id,
          orderNumber: 'Test order ' + id,
          status: ++poll <= 4 ? 'PendingStock' : id === '1' ? 'Confirmed' : 'StockRejected'
        });
      }
      return undefined;
    });
    await boot();
    visit('system');
    fireEvent.click(await screen.findByText('Concurrent checkout test'));
    click('Run checkout test');
    await screen.findByText('Checkout test finished.');
    expect(created).toBe(4);
    expect(screen.getAllByText('Stock Rejected')).toHaveLength(3);
  });
});
