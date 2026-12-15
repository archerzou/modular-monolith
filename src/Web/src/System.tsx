import { useEffect, useState } from 'react';
import { api, type ArchitectureSnapshot, type Order, type ReadinessReport } from './api';
import { ActionForm, Badge, Empty, Title, type ScreenProps } from './ui';

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export default function System({
  token,
  data,
  can,
  done,
  seeded
}: ScreenProps & { seeded: boolean }) {
  const [arch, setArch] = useState<ArchitectureSnapshot>();
  const [ready, setReady] = useState<ReadinessReport>();
  const [error, setError] = useState('');
  const [revision, reload] = useState(0);
  const [results, setResults] = useState<Order[]>([]);
  useEffect(() => {
    let active = true;
    Promise.all([api.getArchitecture(), api.getReadiness()])
      .then(([snapshot, health]) => {
        if (active) {
          setArch(snapshot);
          setReady(health);
          setError('');
        }
      })
      .catch((e: Error) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [revision]);
  return (
    <>
      <Title
        title="System diagnostics"
        description="Service readiness, event delivery and recovery."
      >
        <button className="secondary" onClick={() => reload((n) => n + 1)}>
          Refresh diagnostics
        </button>
      </Title>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {ready && (
        <section className="panel">
          <div className="panel-heading">
            <h2>Readiness</h2>
            <Badge status={ready.status} />
          </div>
          <div className="diagnostics-grid">
            {ready.checks.map((c) => (
              <div key={c.name}>
                <strong>{c.name}</strong>
                <small>
                  {c.status} · {c.durationMs} ms
                </small>
              </div>
            ))}
          </div>
        </section>
      )}
      {arch && (
        <section className="panel">
          <div className="panel-heading">
            <h2>Event subscriptions</h2>
            <span>
              {arch.runtime} · {arch.messagingTransport}
            </span>
          </div>
          <div className="scroll-table">
            <table>
              <thead>
                <tr>
                  <th>Subscription</th>
                  <th>Pending</th>
                  <th>Delivered</th>
                  <th>Retries</th>
                  <th>Dead letters</th>
                </tr>
              </thead>
              <tbody>
                {arch.eventBus.subscriptions.map((s) => (
                  <tr key={s.subscriptionName}>
                    <td>
                      {s.subscriptionName}
                      <small>{s.topicName}</small>
                    </td>
                    <td>{s.pendingMessages}</td>
                    <td>{s.deliveredCount}</td>
                    <td>{s.retriedCount}</td>
                    <td>{s.deadLetteredCount}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="panel-heading">
            <h3>Dead letters</h3>
          </div>
          {arch.eventBus.deadLetters.length ? (
            arch.eventBus.deadLetters.map((d) => (
              <div className="detail" key={d.id}>
                <strong>{d.subscriptionName}</strong>
                <p>{d.errorMessage}</p>
                <ActionForm
                  submit="Replay message"
                  done={(m) => {
                    done(m);
                    reload((n) => n + 1);
                  }}
                  save={async () => {
                    await api.replayDeadLetter(d.id, token);
                    return 'Message queued for replay.';
                  }}
                />
              </div>
            ))
          ) : (
            <Empty>No messages awaiting replay.</Empty>
          )}
        </section>
      )}
      {seeded && can('catalog:modify') && can('inventory:modify') && can('orders:create') && data.categories.length > 0 && (
        <details className="panel diagnostic-lab">
          <summary>Concurrent checkout test</summary>
          <ActionForm
            submit="Run checkout test"
            done={done}
            save={async () => {
              const sku = 'RACE-' + crypto.randomUUID().slice(0, 8).toUpperCase();
              const { productId } = await api.createProduct(
                {
                  categoryId: data.categories[0].id,
                  sku,
                  name: 'Allocation test ' + sku,
                  description: 'Single-unit reservation check',
                  unitPrice: 1,
                  currency: 'USD',
                  weightGrams: 1,
                  publishImmediately: true
                },
                token
              );
              for (let attempt = 0; attempt < 20; attempt++) {
                if (await api.getStockItem(productId).then(() => true, () => false)) break;
                await delay(200);
              }
              await api.adjustStock(
                productId,
                { quantityDelta: 1, reorderThreshold: 0, reason: 'Opening stock' },
                token
              );
              const submitted = await Promise.all(
                ['A', 'B', 'C', 'D'].map((name) =>
                  api.placeOrder(
                    {
                      recipientName: 'Reservation test ' + name,
                      shippingStreet: '100 Test Way',
                      shippingCity: 'Seattle',
                      shippingCountry: 'USA',
                      shippingPostalCode: '98101',
                      items: [{ productId, quantity: 1 }]
                    },
                    token
                  )
                )
              );
              let orders: Order[] = [];
              for (let attempt = 0; attempt < 12; attempt++) {
                orders = await Promise.all(
                  submitted.map((o) => api.getOrderById(o.orderId, token))
                );
                if (orders.every((o) => o.status !== 'PendingStock')) break;
                await delay(250);
              }
              setResults(orders);
              return 'Checkout test finished.';
            }}
          >
            <p>Creates one single-unit SKU and four competing customer orders in this workspace.</p>
          </ActionForm>
          {results.map((o) => (
            <div key={o.id} className="record-id">
              {o.orderNumber}
              <Badge status={o.status} />
            </div>
          ))}
        </details>
      )}
    </>
  );
}
