import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Inventory, Purchasing } from './Inventory';
import { type PurchaseOrder, type StockItem } from './api';
import { ADMIN_SESSION, installFetchMock, jsonResponse } from './test/workspace';
import type { ScreenProps } from './ui';
import type { WorkspaceData } from './workspace';

const date = '2026-12-02T10:30:00Z';
const cable: StockItem = {
  id: 'stock-1',
  productId: '1',
  sku: 'NET-10',
  productName: 'Network cable',
  quantityOnHand: 4,
  quantityReserved: 1,
  availableQuantity: 3,
  reorderThreshold: 4,
  isLowStock: true,
  isDiscontinued: false,
  updatedAtUtc: date
};
const active: PurchaseOrder = {
  id: 'a0000001-001',
  productId: cable.productId,
  sku: cable.sku,
  productName: cable.productName,
  supplier: 'Allied Electric',
  orderedQuantity: 12,
  receivedQuantity: 4,
  status: 'PartiallyReceived',
  createdAtUtc: date,
  updatedAtUtc: date
};
const data: WorkspaceData = {
  stock: [
    {
      ...cable,
      id: 'stock-2',
      productId: '2',
      sku: 'SRV-11',
      productName: 'Rack kit',
      isLowStock: false
    },
    cable,
    {
      ...cable,
      id: 'stock-3',
      productId: '3',
      sku: 'EDG-01',
      productName: 'Edge switch',
      availableQuantity: 0
    },
    {
      ...cable,
      id: 'stock-4',
      productId: '4',
      sku: 'GPU-02',
      productName: 'Legacy card',
      isDiscontinued: true
    }
  ],
  movements: [
    {
      id: 'm1',
      productId: '1',
      sku: cable.sku,
      reference: 'Receipt 42',
      quantityDelta: 4,
      occurredAtUtc: date,
      movementType: 'Restock'
    },
    {
      id: 'm2',
      productId: '1',
      sku: cable.sku,
      reference: 'Order 88',
      quantityDelta: -1,
      occurredAtUtc: date,
      movementType: 'Reserved'
    }
  ],
  purchases: [
    active,
    { ...active, id: 'b0000002-002', status: 'Cancelled', supplier: 'City Supply' },
    { ...active, id: 'c0000003-003', status: 'Received', supplier: 'Depot', receivedQuantity: 12 }
  ],
  orders: [],
  products: [],
  categories: [],
  shipments: []
};
const props = (overrides: Partial<ScreenProps> = {}): ScreenProps => ({
  data,
  filter: '',
  can: (perm) => ADMIN_SESSION.permissions.includes(perm),
  done: vi.fn(),
  token: ADMIN_SESSION.accessToken,
  ...overrides
});

function movementResponse(url: string) {
  if (!url.startsWith('/api/inventory/movements')) return undefined;
  const id = new URL(url, 'http://localhost').searchParams.get('productId');
  return jsonResponse(data.movements.filter((m) => !id || m.productId === id));
}

beforeEach(() => {
  installFetchMock(movementResponse);
});
afterEach(() => vi.unstubAllGlobals());

describe('Inventory and supplier receiving', () => {
  it('links the work queue to the matching filters and shows outstanding units only to warehouse staff', () => {
    const { rerender } = render(<Inventory {...props()} overview />);
    expect(screen.getByRole('link', { name: /Needs replenishment\s*2/ })).toHaveAttribute(
      'href',
      '#inventory/low'
    );
    expect(screen.getByRole('link', { name: /Awaiting receipt\s*1/ })).toHaveAttribute(
      'href',
      '#purchasing/outstanding'
    );
    expect(screen.getByRole('link', { name: /Ready to pick\s*0/ })).toHaveAttribute(
      'href',
      '#shipments/Pending'
    );
    expect(screen.getByText('On order').nextElementSibling).toHaveTextContent('8');
    expect(screen.getByRole('link', { name: /View inventory/ })).toHaveAttribute(
      'href',
      '#inventory'
    );

    rerender(<Inventory {...props({ can: () => false })} overview />);
    expect(screen.queryByText('On order')).not.toBeInTheDocument();
    expect(
      screen.queryByRole('link', { name: /Awaiting receipt|Ready to pick/ })
    ).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Purchase order' })).not.toBeInTheDocument();
  });

  it('filters the ledger and keeps discontinued items and empty movement history read-only', async () => {
    const user = userEvent.setup();
    render(<Inventory {...props({ filter: 'low' })} />);
    expect(screen.getByText('2 of 4 stock items')).toBeVisible();
    const status = screen.getByRole('combobox', { name: 'All stock statuses' });
    await user.selectOptions(status, 'Out of stock');
    expect(screen.getByText('1 of 4 stock items')).toBeVisible();
    await user.type(screen.getByRole('textbox', { name: 'Search products or SKUs' }), 'unknown');
    expect(screen.getByText('No stock items match this view.')).toBeVisible();
    await user.clear(screen.getByRole('textbox', { name: 'Search products or SKUs' }));
    await user.selectOptions(status, 'Discontinued');
    await user.click(screen.getByRole('button', { name: /Legacy card/ }));
    const dialog = within(screen.getByRole('dialog'));
    expect(await dialog.findByText('No recent movements for this SKU.')).toBeVisible();
    expect(dialog.queryByRole('button', { name: 'Order stock' })).not.toBeInTheDocument();
    await user.click(dialog.getByRole('button', { name: 'Close dialog' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('opens a purchase order for a selected SKU and submits the supplier and quantity', async () => {
    const user = userEvent.setup();
    const fetch = installFetchMock((url, init) =>
      init?.method === 'POST'
        ? jsonResponse({ purchaseOrderId: active.id }, 201)
        : movementResponse(url)
    );
    const screenProps = props();
    render(<Inventory {...screenProps} />);
    await user.click(screen.getByRole('button', { name: 'View NET-10' }));
    const dialog = within(screen.getByRole('dialog'));
    expect(await dialog.findByText('+4')).toBeVisible();
    expect(dialog.getByText('-1')).toBeVisible();
    await user.click(dialog.getByRole('button', { name: 'Order stock' }));
    expect(dialog.getByLabelText('Product')).toHaveValue('1');
    expect(dialog.queryByRole('option', { name: /Legacy card/ })).not.toBeInTheDocument();
    await user.type(dialog.getByLabelText('Supplier'), 'Allied Electric');
    await user.type(dialog.getByLabelText('Quantity ordered'), '12');
    await user.click(dialog.getByRole('button', { name: 'Create purchase order' }));
    await waitFor(() => expect(screenProps.done).toHaveBeenCalledWith('PO-A0000001 created.'));
    expect(fetch).toHaveBeenCalledWith(
      '/api/inventory/purchase-orders',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ productId: '1', supplier: 'Allied Electric', quantity: 12 })
      })
    );
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Purchase order' }));
    expect(screen.getByLabelText('Product')).toHaveValue('');
  });

  it('records a direct stock receipt with a reference and keeps adjustment controls out of the read-only view', async () => {
    const user = userEvent.setup();
    const fetch = installFetchMock(movementResponse);
    const screenProps = props();
    const { rerender } = render(<Inventory {...screenProps} />);
    await user.click(screen.getByRole('button', { name: 'View NET-10' }));
    await user.click(screen.getByRole('button', { name: 'Add stock directly' }));
    await user.type(screen.getByLabelText('Quantity received'), '3');
    await user.type(screen.getByLabelText('Reference'), 'Count 19');
    await user.click(screen.getByRole('button', { name: 'Add stock' }));
    await waitFor(() => expect(screenProps.done).toHaveBeenCalledWith('Stock added to NET-10.'));
    expect(fetch).toHaveBeenCalledWith(
      '/api/inventory/stock/1/restock',
      expect.objectContaining({
        body: JSON.stringify({ quantity: 3, reference: 'Count 19' })
      })
    );

    rerender(<Inventory {...props({ can: () => false })} />);
    await user.click(screen.getByRole('button', { name: 'View NET-10' }));
    expect(screen.queryByText('Recent movements')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add stock directly' })).not.toBeInTheDocument();
  });

  it('corrects the on-hand count and reorder point with a reason', async () => {
    const user = userEvent.setup();
    const fetch = installFetchMock(movementResponse);
    const screenProps = props();
    render(<Inventory {...screenProps} />);
    await user.click(screen.getByRole('button', { name: 'View NET-10' }));
    await user.click(screen.getByRole('button', { name: 'Correct count' }));
    expect(screen.getByLabelText('Reorder point')).toHaveValue(4);
    await user.clear(screen.getByLabelText('Change on hand by'));
    await user.type(screen.getByLabelText('Change on hand by'), '-2');
    await user.clear(screen.getByLabelText('Reorder point'));
    await user.type(screen.getByLabelText('Reorder point'), '6');
    await user.type(screen.getByLabelText('Reason'), 'Cycle count');
    await user.click(screen.getByRole('button', { name: 'Save count' }));
    await waitFor(() => expect(screenProps.done).toHaveBeenCalledWith('Count updated for NET-10.'));
    expect(fetch).toHaveBeenCalledWith(
      '/api/inventory/stock/1/adjust',
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({ quantityDelta: -2, reorderThreshold: 6, reason: 'Cycle count' })
      })
    );
  });

  it('filters purchase orders by outstanding balance, supplier and lifecycle status', async () => {
    const user = userEvent.setup();
    render(<Purchasing {...props({ filter: 'outstanding' })} />);
    expect(screen.getByText('Allied Electric')).toBeVisible();
    expect(screen.queryByText('City Supply')).not.toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText('All statuses'), 'Cancelled');
    await user.click(screen.getByRole('button', { name: 'PO-B0000002' }));
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.getByText('Cancelled units').nextElementSibling).toHaveTextContent('8');
    expect(dialog.queryByRole('button', { name: 'Record receipt' })).not.toBeInTheDocument();
    await user.click(dialog.getByRole('button', { name: 'Close dialog' }));
    await user.selectOptions(screen.getByLabelText('All statuses'), '');
    await user.type(screen.getByLabelText('Search purchase orders'), 'Depot');
    expect(screen.getByText('Depot')).toBeVisible();
    expect(screen.queryByText('Allied Electric')).not.toBeInTheDocument();
    await user.type(screen.getByLabelText('Search purchase orders'), 'xyz');
    expect(screen.getByText('No purchase orders match this view.')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Purchase order' }));
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Close dialog' })
    );
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('keeps a rejected delivery reference editable so the operator can retry the receipt', async () => {
    const user = userEvent.setup();
    const fetch = installFetchMock((_url, init) => {
      const { receiptReference } = JSON.parse(String(init?.body));
      return receiptReference === 'Used'
        ? jsonResponse({ detail: 'Reference already used.' }, 409)
        : jsonResponse(null, 204);
    });
    const screenProps = props();
    render(<Purchasing {...screenProps} />);
    await user.click(screen.getByRole('button', { name: 'PO-A0000001' }));
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.getByLabelText('Quantity received')).toHaveAttribute('max', '8');
    await user.type(dialog.getByLabelText('Quantity received'), '5');
    await user.type(dialog.getByLabelText('Delivery reference'), 'Used');
    await user.click(dialog.getByRole('button', { name: 'Record receipt' }));
    expect(await dialog.findByRole('alert')).toHaveTextContent('Reference already used.');
    expect(screenProps.done).not.toHaveBeenCalled();
    expect(dialog.getByLabelText('Quantity received')).toHaveValue(5);
    await user.clear(dialog.getByLabelText('Delivery reference'));
    await user.type(dialog.getByLabelText('Delivery reference'), 'Note 33');
    await user.click(dialog.getByRole('button', { name: 'Record receipt' }));
    await waitFor(() =>
      expect(screenProps.done).toHaveBeenCalledWith('Receipt recorded for PO-A0000001.')
    );
    expect(fetch).toHaveBeenLastCalledWith(
      '/api/inventory/purchase-orders/a0000001-001/receive',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ quantity: 5, receiptReference: 'Note 33' })
      })
    );
  });

  it('requires confirmation before cancelling only the outstanding balance', async () => {
    const user = userEvent.setup();
    const fetch = installFetchMock(() => jsonResponse(null, 204));
    const screenProps = props();
    const { rerender } = render(<Purchasing {...screenProps} />);
    await user.click(screen.getByRole('button', { name: 'PO-A0000001' }));
    await user.click(screen.getByRole('button', { name: 'Cancel outstanding balance' }));
    expect(screen.getByText(/Cancel the remaining 8 units/)).toBeVisible();
    expect(fetch).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Confirm cancellation' }));
    await waitFor(() =>
      expect(screenProps.done).toHaveBeenCalledWith('Outstanding balance cancelled.')
    );
    expect(fetch).toHaveBeenCalledWith(
      '/api/inventory/purchase-orders/a0000001-001/cancel',
      expect.objectContaining({ method: 'POST' })
    );

    rerender(<Purchasing {...props({ can: () => false })} />);
    expect(screen.queryByRole('button', { name: 'Purchase order' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'PO-A0000001' }));
    expect(screen.queryByRole('button', { name: 'Record receipt' })).not.toBeInTheDocument();
  });
});
