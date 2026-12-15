import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import App from './App';
import { ADMIN_SESSION, installFetchMock, jsonResponse, SESSION_KEY } from './test/workspace';

afterEach(() => {
  localStorage.clear();
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
});

async function openWorkspace(
  page: string,
  permissions = ADMIN_SESSION.permissions,
  override?: Parameters<typeof installFetchMock>[0]
) {
  const requests = installFetchMock(override);
  localStorage.setItem(SESSION_KEY, JSON.stringify({ ...ADMIN_SESSION, permissions }));
  window.history.replaceState(null, '', '/#' + page);
  render(<App />);
  await screen.findByRole('table');
  return requests;
}

function clickButton(name: string | RegExp) {
  fireEvent.click(screen.getByRole('button', { name }));
}

function fill(label: string | RegExp, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

function expectWrite(
  requests: ReturnType<typeof installFetchMock>,
  path: string,
  method: string,
  body?: object
) {
  const call = requests.mock.calls.find(([url, init]) => url === path && init?.method === method);
  expect(call, method + ' ' + path).toBeDefined();
  expect(call![1]?.headers).toMatchObject({ Authorization: 'Bearer ' + ADMIN_SESSION.accessToken });
  if (body !== undefined) expect(JSON.parse(String(call![1]?.body))).toEqual(body);
}

describe('Product catalog', () => {
  it('searches by category and filters lifecycle states', async () => {
    await openWorkspace('catalog');
    fill('Search the catalog', 'networking');
    expect(screen.getByText('400G Leaf Switch')).toBeVisible();
    expect(screen.queryByText('Tensor GPU Rack')).not.toBeInTheDocument();
    fill('All statuses', 'Draft');
    expect(screen.getByText('No products match this view.')).toBeVisible();
    fill('Search the catalog', '');
    clickButton(/Quantum Prototype/);
    expect(screen.getByRole('dialog', { name: 'Quantum Prototype' })).toHaveTextContent(
      'Unpublished draft hardware'
    );
    clickButton('Close dialog');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('creates a category and submits a product with its price and publication setting', async () => {
    const requests = await openWorkspace('catalog');
    clickButton('New category');
    clickButton('Close dialog');
    clickButton('New category');
    fill('Category name', 'Power systems');
    fill('Slug', 'power-systems');
    fill('Description', 'Rack power supplies');
    clickButton('Create category');
    await screen.findByText('Category created.');
    expectWrite(requests, '/api/catalog/categories', 'POST', {
      name: 'Power systems',
      slug: 'power-systems',
      description: 'Rack power supplies'
    });

    clickButton('Product');
    clickButton('Close dialog');
    clickButton('Product');
    fill('Product name', 'Leaf switch');
    fill('SKU', 'NET-L3');
    fill('Category', 'cat-2');
    fill('Description', '48-port managed switch');
    fill('Unit price (USD)', '321.50');
    fill('Weight (g)', '1500');
    fireEvent.click(screen.getByLabelText('Publish immediately'));
    clickButton('Create product');
    await screen.findByText('Product created.');
    expectWrite(requests, '/api/catalog/products', 'POST', {
      name: 'Leaf switch',
      sku: 'NET-L3',
      categoryId: 'cat-2',
      description: '48-port managed switch',
      unitPrice: 321.5,
      currency: 'USD',
      weightGrams: 1500,
      publishImmediately: true
    });
  });

  it('publishes a draft, updates pricing, and confirms a discontinuation', async () => {
    const requests = await openWorkspace('catalog');
    clickButton(/Quantum Prototype/);
    clickButton('Publish product');
    await screen.findByText('Product published.');
    expectWrite(requests, '/api/catalog/products/prod-2/publish', 'POST');
    clickButton(/Tensor GPU Rack/);
    fill('New unit price (USD)', '4800');
    clickButton('Update price');
    await screen.findByText('Price updated.');
    expectWrite(requests, '/api/catalog/products/prod-1/price', 'PUT', { unitPrice: 4800 });
    clickButton(/Tensor GPU Rack/);
    fireEvent.click(screen.getByText('Discontinue product'));
    clickButton('Confirm discontinuation');
    await screen.findByText('Product discontinued.');
    expectWrite(requests, '/api/catalog/products/prod-1/discontinue', 'POST');

    clickButton(/Legacy Blade G1/);
    expect(screen.queryByRole('button', { name: 'Update price' })).not.toBeInTheDocument();
    expect(screen.queryByText('Discontinue product')).not.toBeInTheDocument();
  });

  it('lets a viewer inspect a product without offering catalog mutations', async () => {
    await openWorkspace('catalog', []);
    expect(screen.queryByRole('button', { name: 'Product' })).not.toBeInTheDocument();
    clickButton(/Quantum Prototype/);
    expect(screen.getByText('Unpublished draft hardware')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Publish product' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Update price' })).not.toBeInTheDocument();
  });
});

describe('Sales orders', () => {
  it('places a multiple-line order using only active products', async () => {
    const requests = await openWorkspace('orders');
    clickButton('Sales order');
    clickButton('Close dialog');
    clickButton('Sales order');
    fill('Recipient name', 'Rina Cole');
    fill('Street address', '14 Dock Road');
    fill('City', 'York');
    fill('Postal code', 'YO1');
    fill('Country', 'UK');
    const product = screen.getByLabelText('Product');
    expect(within(product).queryByRole('option', { name: /SKU-DRAFT-2/ })).not.toBeInTheDocument();
    fireEvent.change(product, { target: { value: 'prod-1' } });
    fill('Quantity', '2');
    clickButton('Add line');
    clickButton('Add line');
    fireEvent.click(screen.getAllByRole('button', { name: 'Remove line' })[1]);
    fireEvent.change(screen.getAllByLabelText('Product')[1], { target: { value: 'prod-4' } });
    expect(screen.getByText('Order total').parentElement).toHaveTextContent('$11,200.00');
    clickButton('Place order');
    await screen.findByText('ORD-NEW-1 · Confirmed.');
    expectWrite(requests, '/api/orders', 'POST', {
      recipientName: 'Rina Cole',
      shippingStreet: '14 Dock Road',
      shippingCity: 'York',
      shippingCountry: 'UK',
      shippingPostalCode: 'YO1',
      items: [
        { productId: 'prod-1', quantity: 2 },
        { productId: 'prod-4', quantity: 1 }
      ]
    });
  });

  it('searches and filters orders, shows fulfillment exceptions and confirms a cancellation', async () => {
    const requests = await openWorkspace('orders');
    fill('Search sales orders', 'Acme Labs');
    clickButton('ORD-1002');
    expect(screen.getByRole('dialog')).toHaveTextContent('FX-88291');
    expect(screen.queryByText('Cancel order')).not.toBeInTheDocument();
    clickButton('Close dialog');
    fill('All statuses', 'Confirmed');
    expect(screen.getByText('No sales orders match this view.')).toBeVisible();
    fill('Search sales orders', '');
    clickButton('ORD-1001');
    expect(screen.getByRole('dialog')).toHaveTextContent('Tensor GPU Rack');
    fireEvent.click(screen.getByText('Cancel order'));
    fill('Cancellation reason', 'Duplicate order');
    clickButton('Confirm cancellation');
    await screen.findByText('ORD-1001 cancelled.');
    expectWrite(requests, '/api/orders/ord-1/cancel', 'POST', { reason: 'Duplicate order' });
    fill('All statuses', 'StockRejected');
    clickButton('ORD-1003');
    expect(screen.getByText('Insufficient inventory for SKU-GPU-1')).toBeVisible();
  });

  it('supports read-only order review', async () => {
    await openWorkspace('orders', ['orders:read']);
    expect(screen.queryByRole('button', { name: 'Sales order' })).not.toBeInTheDocument();
    clickButton('ORD-1001');
    expect(screen.getByText('Order total')).toBeVisible();
    expect(screen.queryByText('Cancel order')).not.toBeInTheDocument();
  });
});

it.each(['shortage', 'lookup unavailable'])(
  'keeps the order submitted after %s',
  async (outcome) => {
    let polls = 0;
    const requests = await openWorkspace('orders', ADMIN_SESSION.permissions, (url) => {
      if (url !== '/api/orders/ord-created-1') return undefined;
      if (outcome === 'lookup unavailable') return jsonResponse({}, 503);
      return jsonResponse({
        orderNumber: 'ORD-341',
        status: ++polls === 1 ? 'PendingStock' : 'StockRejected',
        rejectionReason: 'Only one unit available.'
      });
    });
    clickButton('Sales order');
    fill('Recipient name', 'Jordan Gray');
    fill('Street address', '12 Water Lane');
    fill('City', 'London');
    fill('Postal code', 'E1 4AA');
    fill('Country', 'UK');
    fill('Product', 'prod-1');
    clickButton('Place order');
    const message =
      outcome === 'shortage'
        ? 'ORD-341 rejected: Only one unit available.'
        : 'Order submitted. Stock confirmation is pending.';
    expect(await screen.findByText(message)).toBeVisible();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(
      requests.mock.calls.filter(([url, init]) => url === '/api/orders' && init?.method === 'POST')
    ).toHaveLength(1);
  }
);

describe('Shipment fulfillment', () => {
  it.each([
    ['SHP-5001', 'Start picking', '/api/shipments/shp-1/start-picking'],
    ['SHP-5002', 'Mark packed', '/api/shipments/shp-2/pack'],
    ['SHP-5003', 'Dispatch shipment', '/api/shipments/shp-3/dispatch'],
    ['SHP-5004', 'Confirm delivery', '/api/shipments/shp-4/deliver']
  ])('offers the next action on shipment %s', async (shipment, action, path) => {
    const requests = await openWorkspace('shipments');
    clickButton(shipment);
    if (action === 'Dispatch shipment') {
      fill('Carrier', 'UPS');
      fill('Tracking code (optional)', '1Z-719');
    }
    clickButton(action);
    await screen.findByText(shipment + ' updated.');
    expectWrite(
      requests,
      path,
      'POST',
      action === 'Dispatch shipment' ? { carrier: 'UPS', trackingCode: '1Z-719' } : undefined
    );
  });

  it('filters the queue and retains tracking details for delivered shipments', async () => {
    await openWorkspace('shipments');
    fill('All statuses', 'Delivered');
    fill('Search shipments', 'Acme');
    expect(screen.getByText('No shipments match this view.')).toBeVisible();
    fill('Search shipments', 'echo');
    clickButton('SHP-5005');
    expect(screen.getByRole('dialog')).toHaveTextContent('DHL-3301');
    expect(screen.queryByRole('button', { name: 'Confirm delivery' })).not.toBeInTheDocument();
    clickButton('Close dialog');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('keeps failed dispatches open so the operator can correct the request and retry', async () => {
    let first = true;
    await openWorkspace('shipments', ADMIN_SESSION.permissions, (url) => {
      if (url.endsWith('/dispatch') && first) {
        first = false;
        return jsonResponse({ detail: 'Tracking reference already assigned.' }, 409);
      }
    });
    clickButton('SHP-5003');
    fill('Carrier', 'DHL');
    clickButton('Dispatch shipment');
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Tracking reference already assigned.'
    );
    fill('Tracking code (optional)', 'DHL-920');
    clickButton('Dispatch shipment');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('shows pick quantities to a viewer without shipment management permissions', async () => {
    await openWorkspace('shipments', ['shipments:read']);
    clickButton('SHP-5001');
    expect(screen.getByRole('dialog')).toHaveTextContent('2 units');
    expect(screen.queryByRole('button', { name: 'Start picking' })).not.toBeInTheDocument();
  });
});
