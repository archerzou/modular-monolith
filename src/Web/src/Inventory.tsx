import { useEffect, useState } from 'react';
import {
  ArrowRight,
  Boxes,
  ChevronRight,
  ClipboardList,
  PackagePlus,
  Plus,
  TriangleAlert,
  Truck
} from 'lucide-react';
import { api, type StockItem, type StockMovement } from './api';
import {
  ActionForm,
  Badge,
  date,
  Empty,
  Fact,
  field,
  Filter,
  matches,
  Modal,
  number,
  poNumber,
  ProductMark,
  RowLink,
  SearchBox,
  Title,
  words,
  type ScreenProps
} from './ui';
import { isOutstanding, onOrder } from './workspace';

function stockStatus(item: StockItem) {
  if (item.isDiscontinued) return 'Discontinued';
  if (item.availableQuantity === 0) return 'Out of stock';
  return item.isLowStock ? 'Low stock' : 'In stock';
}

function PurchaseForm({ data, token, done, initial }: ScreenProps & { initial?: string }) {
  const items = data.stock.filter((s) => !s.isDiscontinued);
  return (
    <ActionForm
      submit="Create purchase order"
      done={done}
      save={async (form) => {
        const result = await api.createPurchaseOrder(
          field(form, 'productId'),
          field(form, 'supplier'),
          Number(form.get('quantity')),
          token
        );
        return poNumber(result.purchaseOrderId) + ' created.';
      }}
    >
      <label>
        Product
        <select name="productId" defaultValue={initial ?? ''} required>
          <option value="" disabled>
            Select a SKU
          </option>
          {items.map((s) => (
            <option key={s.productId} value={s.productId}>
              {s.sku} · {s.productName}
            </option>
          ))}
        </select>
      </label>
      <label>
        Supplier
        <input name="supplier" required pattern=".{1,120}" title="Up to 120 characters" />
      </label>
      <label>
        Quantity ordered
        <input name="quantity" type="number" min="1" max="1000000" step="1" required />
      </label>
    </ActionForm>
  );
}

function StockTable({ stock, select }: { stock: StockItem[]; select: (s: StockItem) => void }) {
  if (!stock.length) return <Empty>No stock items match this view.</Empty>;
  return (
    <div className="scroll-table stock-table">
      <table>
        <thead>
          <tr>
            <th>Product / SKU</th>
            <th className="numeric">On hand</th>
            <th className="numeric">Reserved</th>
            <th className="numeric">Available</th>
            <th>Stock status</th>
            <th aria-label="Details" />
          </tr>
        </thead>
        <tbody>
          {stock.map((s) => (
            <tr key={s.productId}>
              <td>
                <button className="product-cell" onClick={() => select(s)}>
                  <ProductMark sku={s.sku} />
                  <span>
                    <strong>{s.productName}</strong>
                    <small className="mono">{s.sku}</small>
                  </span>
                </button>
              </td>
              <td className="numeric">{number(s.quantityOnHand)}</td>
              <td className="numeric subdued">{number(s.quantityReserved)}</td>
              <td className="numeric strong">{number(s.availableQuantity)}</td>
              <td>
                <Badge status={stockStatus(s)} />
              </td>
              <td>
                <button
                  className="icon-button"
                  aria-label={'View ' + s.sku}
                  onClick={() => select(s)}
                >
                  <ChevronRight size={16} />
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function StockDetail({ stock, ...props }: ScreenProps & { stock: StockItem }) {
  const [action, setAction] = useState('');
  const [movements, setMovements] = useState<StockMovement[]>([]);
  const [movementError, setMovementError] = useState(false);
  const canRead = props.can('inventory:read');
  useEffect(() => {
    let current = true;
    if (canRead)
      api
        .getMovements(props.token, stock.productId)
        .then((rows) => {
          if (current) setMovements(rows);
        })
        .catch(() => {
          if (current) setMovementError(true);
        });
    return () => {
      current = false;
    };
  }, [props.token, stock.productId, canRead]);
  if (action === 'purchase') return <PurchaseForm {...props} initial={stock.productId} />;
  if (action === 'count')
    return (
      <ActionForm
        submit="Save count"
        done={props.done}
        save={async (f) => {
          await api.adjustStock(
            stock.productId,
            {
              quantityDelta: Number(f.get('delta')),
              reorderThreshold: Number(f.get('reorder')),
              reason: field(f, 'reason')
            },
            props.token
          );
          return 'Count updated for ' + stock.sku + '.';
        }}
      >
        <div className="form-pair">
          <label>
            Change on hand by
            <input name="delta" type="number" defaultValue="0" required />
          </label>
          <label>
            Reorder point
            <input name="reorder" type="number" min="0" defaultValue={stock.reorderThreshold} required />
          </label>
        </div>
        <label>
          Reason
          <input name="reason" required maxLength={250} placeholder="Opening stock" />
        </label>
      </ActionForm>
    );
  if (action === 'adjust')
    return (
      <ActionForm
        submit="Add stock"
        done={props.done}
        save={async (f) => {
          await api.restock(
            stock.productId,
            Number(f.get('quantity')),
            field(f, 'reference'),
            props.token
          );
          return 'Stock added to ' + stock.sku + '.';
        }}
      >
        <label>
          Quantity received
          <input name="quantity" type="number" min="1" required />
        </label>
        <label>
          Reference
          <input name="reference" required maxLength={100} />
        </label>
      </ActionForm>
    );
  return (
    <div className="detail">
      <div className="record-id">
        {stock.sku}
        <Badge status={stockStatus(stock)} />
      </div>
      <dl className="facts">
        <Fact label="On hand">{stock.quantityOnHand}</Fact>
        <Fact label="Reserved">{stock.quantityReserved}</Fact>
        <Fact label="Available">{stock.availableQuantity}</Fact>
        <Fact label="Reorder point">{stock.reorderThreshold}</Fact>
        {props.can('inventory:modify') && (
          <Fact label="On order">{onOrder(props.data.purchases, stock.productId)}</Fact>
        )}
      </dl>
      {props.can('inventory:modify') && !stock.isDiscontinued && (
        <div className="buttons">
          <button className="primary" onClick={() => setAction('purchase')}>
            Order stock
          </button>
          <button className="secondary" onClick={() => setAction('adjust')}>
            Add stock directly
          </button>
          <button className="secondary" onClick={() => setAction('count')}>
            Correct count
          </button>
        </div>
      )}
      {canRead && (
        <>
          <h3>Recent movements</h3>
          {movements.length ? (
            <ul className="activity">
              {movements.map((m) => (
                <li key={m.id}>
                  <div>
                    <strong>{words(m.movementType)}</strong>
                    <small>
                      {m.reference} · {date(m.occurredAtUtc)}
                    </small>
                  </div>
                  <b className="mono">
                    {m.quantityDelta > 0 ? '+' : ''}
                    {m.quantityDelta}
                  </b>
                </li>
              ))}
            </ul>
          ) : (
            <Empty>
              {movementError
                ? 'Could not load recent movements.'
                : 'No recent movements for this SKU.'}
            </Empty>
          )}
        </>
      )}
    </div>
  );
}

export function Inventory({ overview = false, ...props }: ScreenProps & { overview?: boolean }) {
  const { data, can } = props;
  const [selected, setSelected] = useState<StockItem | 'create' | null>(null);
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState(props.filter === 'low' ? 'Needs replenishment' : '');
  const low = data.stock.filter((s) => s.isLowStock && !s.isDiscontinued);
  const ordered = data.purchases.filter(isOutstanding);
  const stock = [...data.stock].sort(
    (a, b) =>
      Number(b.isLowStock && !b.isDiscontinued) - Number(a.isLowStock && !a.isDiscontinued) ||
      a.productName.localeCompare(b.productName)
  );
  const visible = overview
    ? stock.slice(0, 6)
    : stock.filter(
        (s) =>
          matches(search, s.sku, s.productName) &&
          (!status ||
            (status === 'Needs replenishment' ? low.includes(s) : status === stockStatus(s)))
      );
  const finish = (message: string) => {
    setSelected(null);
    props.done(message);
  };
  return (
    <>
      <Title
        title={overview ? 'Warehouse overview' : 'Inventory'}
        description={
          overview
            ? 'Stock position and open work across your warehouse.'
            : 'Review stock balances, replenishment needs and recent movements.'
        }
      >
        {can('inventory:modify') && (
          <button className="primary" onClick={() => setSelected('create')}>
            <Plus size={17} />
            Purchase order
          </button>
        )}
      </Title>
      {overview && (
        <div className="overview-grid">
          <section className="stock-summary">
            <div className="stock-summary-content">
              <div className="summary-label">
                <Boxes size={16} /> Stock on hand
              </div>
              <div className="hero-number">
                {number(stock.reduce((n, s) => n + s.quantityOnHand, 0))}
                <span>units</span>
              </div>
              <dl className="summary-stats">
                <Fact label="Available">
                  {number(stock.reduce((n, s) => n + s.availableQuantity, 0))}
                </Fact>
                <Fact label="Reserved">
                  {number(stock.reduce((n, s) => n + s.quantityReserved, 0))}
                </Fact>
                {can('inventory:modify') && (
                  <Fact label="On order">{number(onOrder(data.purchases))}</Fact>
                )}
              </dl>
            </div>
          </section>
          <section className="panel queue">
            <div className="panel-heading">
              <h2>Work queue</h2>
              <ClipboardList size={17} />
            </div>
            <a href="#inventory/low">
              <span className="queue-icon amber">
                <TriangleAlert />
              </span>
              <span>Needs replenishment</span>
              <b>{low.length}</b>
              <ChevronRight />
            </a>
            {can('inventory:modify') && (
              <a href="#purchasing/outstanding">
                <span className="queue-icon blue">
                  <PackagePlus />
                </span>
                <span>Awaiting receipt</span>
                <b>{ordered.length}</b>
                <ChevronRight />
              </a>
            )}
            {can('shipments:read') && (
              <a href="#shipments/Pending">
                <span className="queue-icon green">
                  <Truck />
                </span>
                <span>Ready to pick</span>
                <b>{data.shipments.filter((s) => s.status === 'Pending').length}</b>
                <ChevronRight />
              </a>
            )}
          </section>
        </div>
      )}
      <section className="panel">
        <div className="panel-heading">
          <div className="heading-count">
            <h2>{overview ? 'Stock ledger' : 'Stock items'}</h2>
            <span>{stock.length}</span>
          </div>
          {overview && (
            <a className="text-link" href="#inventory">
              View inventory <ArrowRight size={15} />
            </a>
          )}
        </div>
        {!overview && (
          <div className="toolbar">
            <SearchBox label="Search products or SKUs" value={search} change={setSearch} />
            <Filter
              label="All stock statuses"
              options={[
                'Needs replenishment',
                'In stock',
                'Low stock',
                'Out of stock',
                'Discontinued'
              ]}
              value={status}
              change={setStatus}
            />
          </div>
        )}
        <StockTable stock={visible} select={setSelected} />
        <div className="table-foot">
          {number(visible.length)} of {number(stock.length)} stock items
        </div>
      </section>
      {!overview && can('inventory:read') && (
        <details className="panel diagnostic-lab">
          <summary>Warehouse movement history</summary>
          {data.movements.length ? (
            <div className="scroll-table">
              <table>
                <thead>
                  <tr>
                    <th>Recorded</th>
                    <th>SKU</th>
                    <th>Movement</th>
                    <th>Reference</th>
                    <th className="numeric">Quantity</th>
                  </tr>
                </thead>
                <tbody>
                  {data.movements.map((m) => (
                    <tr key={m.id}>
                      <td>{date(m.occurredAtUtc)}</td>
                      <td className="mono">{m.sku}</td>
                      <td>{words(m.movementType)}</td>
                      <td>{m.reference}</td>
                      <td className="numeric">{m.quantityDelta}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <Empty>No stock movements recorded.</Empty>
          )}
        </details>
      )}
      {selected && (
        <Modal
          title={selected === 'create' ? 'New purchase order' : selected.productName}
          close={() => setSelected(null)}
        >
          {selected === 'create' ? (
            <PurchaseForm {...props} done={finish} />
          ) : (
            <StockDetail {...props} stock={selected} done={finish} />
          )}
        </Modal>
      )}
    </>
  );
}

export function Purchasing(props: ScreenProps) {
  const { data, token, can } = props;
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState(props.filter === 'outstanding' ? 'Outstanding' : '');
  const [active, setActive] = useState('');
  const [action, setAction] = useState('');
  const po = data.purchases.find((p) => p.id === active);
  const rows = data.purchases.filter(
    (p) =>
      matches(search, p.sku, p.supplier, p.productName, poNumber(p.id)) &&
      (!filter || (filter === 'Outstanding' ? isOutstanding(p) : p.status === filter))
  );
  const finish = (message: string) => {
    setActive('');
    props.done(message);
  };
  return (
    <>
      <Title
        title="Purchase orders"
        description="Order from suppliers and reconcile deliveries against outstanding quantities."
      >
        {can('inventory:modify') && (
          <button className="primary" onClick={() => setActive('new')}>
            <Plus size={16} />
            Purchase order
          </button>
        )}
      </Title>
      <section className="panel">
        <div className="toolbar">
          <SearchBox value={search} change={setSearch} label="Search purchase orders" />
          <Filter
            label="All statuses"
            options={['Outstanding', 'Open', 'PartiallyReceived', 'Received', 'Cancelled']}
            value={filter}
            change={setFilter}
          />
        </div>
        {rows.length ? (
          <div className="scroll-table">
            <table>
              <thead>
                <tr>
                  <th>Purchase order</th>
                  <th>Supplier</th>
                  <th>SKU</th>
                  <th className="numeric">Received / ordered</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((p) => (
                  <tr key={p.id}>
                    <td>
                      <RowLink
                        onClick={() => {
                          setActive(p.id);
                          setAction('');
                        }}
                      >
                        {poNumber(p.id)}
                      </RowLink>
                      <small>{date(p.createdAtUtc)}</small>
                    </td>
                    <td>{p.supplier}</td>
                    <td className="mono">{p.sku}</td>
                    <td className="numeric">
                      {p.receivedQuantity} / {p.orderedQuantity}
                    </td>
                    <td>
                      <Badge status={p.status} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty>No purchase orders match this view.</Empty>
        )}
      </section>
      {active === 'new' && (
        <Modal title="New purchase order" close={() => setActive('')}>
          <PurchaseForm {...props} done={finish} />
        </Modal>
      )}
      {po && (
        <Modal title={poNumber(po.id)} close={() => setActive('')}>
          <div className="detail">
            <div className="record-id">
              {po.supplier}
              <Badge status={po.status} />
            </div>
            <p>
              {po.productName} <small className="mono">{po.sku}</small>
            </p>
            <dl className="facts">
              <Fact label="Ordered">{po.orderedQuantity}</Fact>
              <Fact label="Received">{po.receivedQuantity}</Fact>
              <Fact label={po.status === 'Cancelled' ? 'Cancelled units' : 'Remaining'}>
                {po.orderedQuantity - po.receivedQuantity}
              </Fact>
            </dl>
            {can('inventory:modify') &&
              isOutstanding(po) &&
              (action === 'cancel' ? (
                <ActionForm
                  danger
                  submit="Confirm cancellation"
                  done={finish}
                  save={async () => {
                    await api.cancelPurchaseOrder(po.id, token);
                    return 'Outstanding balance cancelled.';
                  }}
                >
                  <p>
                    Cancel the remaining {po.orderedQuantity - po.receivedQuantity} units? Earlier
                    receipts stay in stock.
                  </p>
                </ActionForm>
              ) : (
                <>
                  <ActionForm
                    submit="Record receipt"
                    done={finish}
                    save={async (form) => {
                      await api.receivePurchaseOrder(
                        po.id,
                        Number(form.get('quantity')),
                        field(form, 'reference'),
                        token
                      );
                      return 'Receipt recorded for ' + poNumber(po.id) + '.';
                    }}
                  >
                    <label>
                      Delivery reference
                      <input
                        name="reference"
                        required
                        pattern=".{1,100}"
                        placeholder="Supplier delivery note"
                      />
                    </label>
                    <label>
                      Quantity received
                      <input
                        name="quantity"
                        type="number"
                        min="1"
                        max={po.orderedQuantity - po.receivedQuantity}
                        required
                      />
                    </label>
                  </ActionForm>
                  <button className="text-danger" onClick={() => setAction('cancel')}>
                    Cancel outstanding balance
                  </button>
                </>
              ))}
          </div>
        </Modal>
      )}
    </>
  );
}
