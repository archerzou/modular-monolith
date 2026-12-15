// Seeds one runtime with the same deterministic data set before it is measured:
// categories, an active catalog with stock, a pool of customers with tokens, and order history.
// run.sh registers the admin and warehouse users and promotes them in SQL first, because registration
// only ever grants the Customer role. The data set is handed to workload.js through out/seed.json.
import http from 'k6/http';
import { sleep } from 'k6';
import { BASE_URL, headers, login, mulberry32, mustStatus } from './lib.js';

const CATEGORY_COUNT = Number(__ENV.SEED_CATEGORIES || 12);
const PRODUCT_COUNT = Number(__ENV.SEED_PRODUCTS || 600);
const CUSTOMER_COUNT = Number(__ENV.SEED_CUSTOMERS || 300);
const ORDERS_PER_CUSTOMER = Number(__ENV.SEED_ORDERS_PER_CUSTOMER || 3);
const OPENING_STOCK = 1000000;
const PASSWORD = 'Bench!Password123';
const BATCH = 16;

export const options = {
  vus: 1,
  iterations: 1,
  setupTimeout: '15m',
  summaryTrendStats: ['avg', 'p(95)'],
};

function batched(requests, expected, what) {
  const responses = [];
  for (let i = 0; i < requests.length; i += BATCH) {
    const chunk = http.batch(requests.slice(i, i + BATCH));
    chunk.forEach((r) => mustStatus(r, expected, what));
    responses.push(...chunk);
  }
  return responses;
}

function waitFor(what, timeoutSeconds, check) {
  const deadline = Date.now() + timeoutSeconds * 1000;
  while (Date.now() < deadline) {
    if (check()) return;
    sleep(0.25);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const ADJECTIVES = ['Rackmount', 'Rugged', 'Compact', 'Redundant', 'Low-Latency', 'Fanless', 'Modular', 'High-Density'];
const NOUNS = ['Blade Server', 'Optical Transceiver', 'ToR Switch', 'Edge Gateway', 'NVMe Shelf', 'PDU', 'Inference Card', 'Patch Panel', 'Sensor Hub', 'UPS Module'];

export function setup() {
  const rnd = mulberry32(20261208);
  const admin = login('admin@bench.local', PASSWORD);
  const warehouse = login('warehouse@bench.local', PASSWORD);
  const adminHeaders = { headers: headers(admin) };

  const categoryIds = batched(
    Array.from({ length: CATEGORY_COUNT }, (_, i) => ['POST', `${BASE_URL}/api/catalog/categories`, JSON.stringify({
      slug: `bench-category-${i}`,
      name: `Bench Category ${String(i).padStart(2, '0')}`,
      description: 'Benchmark data set category.',
    }), adminHeaders]),
    201, 'create category').map((r) => r.json('categoryId'));

  const productIds = batched(
    Array.from({ length: PRODUCT_COUNT }, (_, i) => {
      const name = `${ADJECTIVES[Math.floor(rnd() * ADJECTIVES.length)]} ${NOUNS[Math.floor(rnd() * NOUNS.length)]} ${i}`;
      return ['POST', `${BASE_URL}/api/catalog/products`, JSON.stringify({
        categoryId: categoryIds[i % CATEGORY_COUNT],
        sku: `BENCH-${String(i).padStart(5, '0')}`,
        name,
        description: `${name} for the runtime benchmark catalog. Ships from the central warehouse within two business days.`,
        unitPrice: Math.round((20 + rnd() * 9000) * 100) / 100,
        currency: 'USD',
        weightGrams: 100 + Math.floor(rnd() * 15000),
        publishImmediately: true,
      }), adminHeaders];
    }),
    201, 'create product').map((r) => r.json('productId'));

  // Inventory provisions stock items asynchronously from product-published.
  waitFor('stock items', 120, () => {
    const res = http.get(`${BASE_URL}/api/inventory/stock?pageSize=1`);
    return res.status === 200 && res.json('totalCount') >= PRODUCT_COUNT;
  });

  batched(
    productIds.map((id) => ['POST', `${BASE_URL}/api/inventory/stock/${id}/restock`,
      JSON.stringify({ quantity: OPENING_STOCK, reference: 'Benchmark opening stock' }), adminHeaders]),
    204, 'restock');

  const customers = [];
  for (let i = 0; i < CUSTOMER_COUNT; i += BATCH) {
    const emails = [];
    for (let j = i; j < Math.min(i + BATCH, CUSTOMER_COUNT); j++) emails.push(`customer${j}@bench.local`);
    const regs = http.batch(emails.map((email, k) => ['POST', `${BASE_URL}/api/users/register`, JSON.stringify({
      email, password: PASSWORD, firstName: `Buyer${i + k}`, lastName: 'Bench',
    }), { headers: headers() }]));
    regs.forEach((r) => mustStatus(r, 201, 'register customer'));
    const logins = http.batch(emails.map((email) => ['POST', `${BASE_URL}/api/users/login`,
      JSON.stringify({ email, password: PASSWORD }), { headers: headers() }]));
    logins.forEach((r, k) => {
      mustStatus(r, 200, 'login customer');
      customers.push({ email: emails[k], userId: r.json('userId'), token: r.json('accessToken'), orderIds: [] });
    });
  }

  // Order history: every customer has a few orders before the measurement starts.
  const orderRequests = [];
  customers.forEach((c, ci) => {
    for (let o = 0; o < ORDERS_PER_CUSTOMER; o++) {
      const first = productIds[Math.floor(rnd() * productIds.length)];
      const second = productIds[Math.floor(rnd() * productIds.length)];
      orderRequests.push({ ci, req: ['POST', `${BASE_URL}/api/orders`, JSON.stringify({
        recipientName: `Buyer${ci} Bench`,
        shippingStreet: `${100 + ci} Benchmark Way`,
        shippingCity: 'Belgrade',
        shippingCountry: 'RS',
        shippingPostalCode: '11000',
        items: [{ productId: first, quantity: 1 + Math.floor(rnd() * 3) }, { productId: second, quantity: 1 }],
      }), { headers: headers(c.token, { 'Idempotency-Key': `seed-${ci}-${o}` }) }] });
    }
  });
  const orderResponses = batched(orderRequests.map((o) => o.req), 201, 'seed order');
  orderResponses.forEach((r, i) => customers[orderRequests[i].ci].orderIds.push(r.json('orderId')));

  waitFor('order saga to settle', 180, () => {
    const res = http.get(`${BASE_URL}/api/orders/overview`, adminHeaders);
    return res.status === 200 && res.json('pendingStockCount') === 0 && res.json('totalOrders') >= orderRequests.length;
  });

  return { password: PASSWORD, adminToken: admin, warehouseToken: warehouse, categoryIds, productIds, customers };
}

export default function () {}

export function handleSummary(data) {
  return { '/bench/out/seed.json': JSON.stringify(data.setup_data) };
}
