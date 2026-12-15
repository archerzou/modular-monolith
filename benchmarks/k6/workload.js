// The measured workload: a B2B storefront day compressed into one request mix.
// Anonymous shoppers browse and search the catalog and check stock, signed-in buyers look at their orders
// and place new ones with an Idempotency-Key (some retried, as a flaky client would), and warehouse staff
// dispatch and deliver shipments as fast as orders come in, which drives the full outbox -> event bus ->
// inbox saga in the background and takes every order through its whole lifecycle.
//
// PHASE selects the executor:
//   warmup    constant VUs, not recorded (lets JITs and connection pools settle)
//   steady    open model at a fixed arrival rate: latency, CPU and memory at the same load for every runtime
//   capacity  closed model, VUs with no think time: the most throughput the runtime reaches. Sign-in and
//             registration are left out: each is one Argon2id hash, a fixed cost that is the same in every
//             language, and in a closed loop a queue of hashes would hold back every other request
//   signin    closed model of sign-ins only: how many Argon2id-hashed sign-ins per second the runtime serves
//   sustained open model at the arrival rate run.sh is probing or holding: the most throughput the runtime
//             keeps up with (latency in bounds and the saga backlog flat), so it could go on indefinitely
import http from 'k6/http';
import { check } from 'k6';
import { SharedArray } from 'k6/data';
import { BASE_URL, headers, pick, randInt, uuid } from './lib.js';

const seed = JSON.parse(open('/bench/out/seed.json'));
const customers = new SharedArray('customers', () => seed.customers);
const productIds = new SharedArray('products', () => seed.productIds);
const categoryIds = new SharedArray('categories', () => seed.categoryIds);

const PHASE = __ENV.PHASE || 'steady';
const DURATION = __ENV.DURATION || '60s';
const RATE = Number(__ENV.RATE || 400);
const VUS = Number(__ENV.VUS || 64);

const SCENARIOS = {
  warmup: { executor: 'constant-vus', vus: Number(__ENV.WARMUP_VUS || 16), duration: __ENV.WARMUP_DURATION || '30s' },
  steady: { executor: 'constant-arrival-rate', rate: RATE, timeUnit: '1s', duration: DURATION, preAllocatedVUs: 100, maxVUs: 1000 },
  capacity: { executor: 'constant-vus', vus: VUS, duration: DURATION },
  signin: { executor: 'constant-vus', vus: Number(__ENV.SIGNIN_VUS || 32), duration: DURATION },
  // Enough VUs that the arrival rate is never limited by k6 while latency is inside the limit; when the
  // runtime falls behind, k6 runs out of VUs and reports the iterations it could not start as dropped.
  sustained: { executor: 'constant-arrival-rate', rate: RATE, timeUnit: '1s', duration: DURATION, preAllocatedVUs: 500, maxVUs: 2000 },
};

// Weighted user actions. A warehouse action dispatches or delivers every open shipment of one customer, so
// requests come out at roughly three quarters reads and one quarter writes, including Argon2id logins.
const ACTIONS = [
  ['browseCatalog', 22],
  ['browseFiltered', 6],
  ['viewProduct', 14],
  ['listCategories', 6],
  ['checkStock', 8],
  ['listStock', 2],
  ['me', 5],
  ['myOrders', 9],
  ['orderDetail', 5],
  ['ordersOverview', 3],
  ['myShipments', 3],
  ['placeOrder', 10],
  ['cancelOrder', 1],
  ['updateProfile', 1],
  ['login', 0.5],
  ['register', 0.2],
  ['dispatchShipment', 2],
  ['deliverShipment', 1],
  ['restock', 0.5],
];
// The capacity phase measures the request path without password hashing, which the signin phase measures on its
// own; the sign-in phase runs nothing else.
const PHASE_WEIGHTS = {
  capacity: { login: 0, register: 0 },
  signin: Object.fromEntries(ACTIONS.map((a) => [a[0], a[0] === 'login' ? 1 : 0])),
};
// WEIGHTS='{"login":0}' overrides weights for experiments; published runs use the defaults above.
const OVERRIDES = Object.assign({}, PHASE_WEIGHTS[PHASE] || {}, __ENV.WEIGHTS ? JSON.parse(__ENV.WEIGHTS) : {});
ACTIONS.forEach((a) => { if (OVERRIDES[a[0]] !== undefined) a[1] = Number(OVERRIDES[a[0]]); });
const TOTAL_WEIGHT = ACTIONS.reduce((s, a) => s + a[1], 0);

const ENDPOINTS = [
  'GET /api/catalog/products', 'GET /api/catalog/products/{id}', 'GET /api/catalog/categories',
  'GET /api/inventory/stock', 'GET /api/inventory/stock/{productId}', 'GET /api/users/me',
  'GET /api/orders', 'GET /api/orders/{id}', 'GET /api/orders/overview', 'GET /api/shipments',
  'POST /api/orders', 'POST /api/orders/{id}/cancel', 'PUT /api/users/me/profile', 'POST /api/users/login',
  'POST /api/users/register', 'POST /api/shipments/{id}/dispatch', 'POST /api/shipments/{id}/deliver',
  'POST /api/inventory/stock/{productId}/restock',
];

const thresholds = {};
// A threshold per endpoint makes k6 keep a sub-metric for it; the condition itself always passes.
ENDPOINTS.forEach((name) => {
  thresholds[`http_req_duration{name:${name}}`] = ['max>=0'];
  thresholds[`http_reqs{name:${name}}`] = ['count>=0'];
  thresholds[`http_req_failed{name:${name}}`] = ['rate>=0'];
});
// Status codes worth telling apart when something fails (0 is a transport error or timeout).
const STATUSES = ['0', '400', '401', '403', '404', '409', '429', '500', '502', '503', '504'];
STATUSES.forEach((status) => { thresholds[`http_reqs{status:${status}}`] = ['count>=0']; });

export const options = {
  scenarios: { [PHASE]: SCENARIOS[PHASE] },
  thresholds,
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
  discardResponseBodies: false,
  noConnectionReuse: false,
  insecureSkipTLSVerify: true,
};

const ok200 = http.expectedStatuses(200);
// Races between buyers and the warehouse (cancel after picking, two staff on one shipment) are expected.
const okOrConflict = http.expectedStatuses(204, 409);

function get(path, name, token) {
  return http.get(`${BASE_URL}${path}`, { headers: headers(token), tags: { name }, responseCallback: ok200 });
}

const recentOrders = {}; // per VU: customer index -> order ids placed during this run

function customer() {
  const index = Math.floor(Math.random() * customers.length);
  return { index, c: customers[index] };
}

function orderBody(c) {
  const lines = randInt(1, 3);
  const items = [];
  for (let i = 0; i < lines; i++) items.push({ productId: pick(productIds), quantity: randInt(1, 3) });
  return JSON.stringify({
    recipientName: `${c.email.split('@')[0]} Bench`,
    shippingStreet: `${randInt(1, 999)} Benchmark Way`,
    shippingCity: 'Belgrade',
    shippingCountry: 'RS',
    shippingPostalCode: '11000',
    items,
  });
}

const handlers = {
  browseCatalog() {
    get(`/api/catalog/products?page=${randInt(1, 8)}&pageSize=25`, 'GET /api/catalog/products');
  },
  browseFiltered() {
    if (Math.random() < 0.5) {
      get(`/api/catalog/products?categoryId=${pick(categoryIds)}&status=Active&page=1&pageSize=25`, 'GET /api/catalog/products');
    } else {
      get(`/api/catalog/products?search=${pick(['server', 'switch', 'gateway', 'optical', 'edge', 'nvme'])}&page=1&pageSize=25`, 'GET /api/catalog/products');
    }
  },
  viewProduct() {
    get(`/api/catalog/products/${pick(productIds)}`, 'GET /api/catalog/products/{id}');
  },
  listCategories() {
    get('/api/catalog/categories', 'GET /api/catalog/categories');
  },
  checkStock() {
    get(`/api/inventory/stock/${pick(productIds)}`, 'GET /api/inventory/stock/{productId}');
  },
  listStock() {
    get(`/api/inventory/stock?page=${randInt(1, 10)}&pageSize=50`, 'GET /api/inventory/stock');
  },
  me() {
    get('/api/users/me', 'GET /api/users/me', customer().c.token);
  },
  myOrders() {
    get('/api/orders?page=1&pageSize=10', 'GET /api/orders', customer().c.token);
  },
  orderDetail() {
    const { index, c } = customer();
    const ids = (recentOrders[index] || []).concat(c.orderIds);
    get(`/api/orders/${pick(ids)}`, 'GET /api/orders/{id}', c.token);
  },
  ordersOverview() {
    get('/api/orders/overview', 'GET /api/orders/overview', customer().c.token);
  },
  myShipments() {
    get('/api/shipments?page=1&pageSize=10', 'GET /api/shipments', customer().c.token);
  },
  placeOrder() {
    const { index, c } = customer();
    const body = orderBody(c);
    const params = {
      headers: headers(c.token, { 'Idempotency-Key': uuid() }),
      tags: { name: 'POST /api/orders' },
      responseCallback: http.expectedStatuses(201),
    };
    const res = http.post(`${BASE_URL}/api/orders`, body, params);
    if (res.status !== 201) return;
    const orderId = res.json('orderId');
    const list = recentOrders[index] || (recentOrders[index] = []);
    list.push(orderId);
    if (list.length > 20) list.shift();
    // One placement in ten is retried with the same key, as a client that lost the response would.
    if (Math.random() < 0.1) {
      const retry = http.post(`${BASE_URL}/api/orders`, body, params);
      check(retry, { 'idempotent retry returns the same order': (r) => r.status === 201 && r.json('orderId') === orderId });
    }
  },
  cancelOrder() {
    const { index, c } = customer();
    const list = recentOrders[index];
    if (!list || list.length === 0) return handlers.placeOrder();
    const id = list.pop();
    http.post(`${BASE_URL}/api/orders/${id}/cancel`, JSON.stringify({ reason: 'Changed my mind' }),
      { headers: headers(c.token), tags: { name: 'POST /api/orders/{id}/cancel' }, responseCallback: okOrConflict });
  },
  updateProfile() {
    const { c } = customer();
    http.put(`${BASE_URL}/api/users/me/profile`, JSON.stringify({ firstName: pick(['Ana', 'Liam', 'Sora', 'Marko', 'Elena']), lastName: 'Bench' }),
      { headers: headers(c.token), tags: { name: 'PUT /api/users/me/profile' }, responseCallback: http.expectedStatuses(204) });
  },
  login() {
    const { c } = customer();
    http.post(`${BASE_URL}/api/users/login`, JSON.stringify({ email: c.email, password: seed.password }),
      { headers: headers(), tags: { name: 'POST /api/users/login' }, responseCallback: ok200 });
  },
  register() {
    http.post(`${BASE_URL}/api/users/register`, JSON.stringify({ email: `${uuid()}@bench.local`, password: seed.password, firstName: 'New', lastName: 'Buyer' }),
      { headers: headers(), tags: { name: 'POST /api/users/register' }, responseCallback: http.expectedStatuses(201) });
  },
  // The warehouse works through one customer's open shipments at a time, so shipments are dispatched and
  // delivered as fast as orders come in and the open queues stay short however long the run is. The list is
  // read in that customer's scope because the staff list has no customer filter.
  dispatchShipment() {
    const list = get('/api/shipments?status=Pending&page=1&pageSize=25', 'GET /api/shipments', customer().c.token);
    const items = (list.status === 200 && list.json('items')) || [];
    items.forEach((shipment) => {
      http.post(`${BASE_URL}/api/shipments/${shipment.id}/dispatch`, JSON.stringify({ carrier: pick(['DHL', 'UPS', 'FedEx']) }),
        { headers: headers(seed.warehouseToken), tags: { name: 'POST /api/shipments/{id}/dispatch' }, responseCallback: okOrConflict });
    });
  },
  deliverShipment() {
    const list = get('/api/shipments?status=Dispatched&page=1&pageSize=25', 'GET /api/shipments', customer().c.token);
    const items = (list.status === 200 && list.json('items')) || [];
    items.forEach((shipment) => {
      http.post(`${BASE_URL}/api/shipments/${shipment.id}/deliver`, null,
        { headers: headers(seed.warehouseToken), tags: { name: 'POST /api/shipments/{id}/deliver' }, responseCallback: okOrConflict });
    });
  },
  restock() {
    http.post(`${BASE_URL}/api/inventory/stock/${pick(productIds)}/restock`, JSON.stringify({ quantity: 500, reference: 'Supplier delivery' }),
      { headers: headers(seed.warehouseToken), tags: { name: 'POST /api/inventory/stock/{productId}/restock' }, responseCallback: http.expectedStatuses(204) });
  },
};

export default function () {
  let roll = Math.random() * TOTAL_WEIGHT;
  for (const [name, weight] of ACTIONS) {
    roll -= weight;
    if (roll < 0) return handlers[name]();
  }
  return handlers.browseCatalog();
}

function trend(metric) {
  if (!metric) return null;
  const v = metric.values;
  return { avg: v.avg, min: v.min, p50: v.med, p90: v['p(90)'], p95: v['p(95)'], p99: v['p(99)'], max: v.max };
}

export function handleSummary(data) {
  const m = data.metrics;
  const endpoints = {};
  ENDPOINTS.forEach((name) => {
    const sub = m[`http_req_duration{name:${name}}`];
    const reqs = m[`http_reqs{name:${name}}`];
    const failed = m[`http_req_failed{name:${name}}`];
    if (sub && sub.values && sub.values.avg > 0) {
      endpoints[name] = Object.assign({
        requests: reqs ? reqs.values.count : null,
        failed: failed ? failed.values.passes : null,
      }, trend(sub));
    }
  });
  const result = {
    phase: PHASE,
    config: SCENARIOS[PHASE],
    durationSeconds: data.state.testRunDurationMs / 1000,
    requests: m.http_reqs ? m.http_reqs.values.count : 0,
    rps: m.http_reqs ? m.http_reqs.values.rate : 0,
    iterations: m.iterations ? m.iterations.values.count : 0,
    droppedIterations: m.dropped_iterations ? m.dropped_iterations.values.count : 0,
    failedRate: m.http_req_failed ? m.http_req_failed.values.rate : 0,
    failedRequests: m.http_req_failed ? m.http_req_failed.values.passes : 0,
    checksFailed: m.checks ? m.checks.values.fails : 0,
    latencyMs: trend(m.http_req_duration),
    statusCounts: STATUSES.reduce((acc, status) => {
      const metric = m[`http_reqs{status:${status}}`];
      if (metric && metric.values.count > 0) acc[status] = metric.values.count;
      return acc;
    }, {}),
    dataReceivedBytes: m.data_received ? m.data_received.values.count : 0,
    dataSentBytes: m.data_sent ? m.data_sent.values.count : 0,
    endpoints,
  };
  return {
    [`/bench/out/k6-${PHASE}.json`]: JSON.stringify(result, null, 2),
    stdout: `${PHASE}: ${result.requests} requests, ${result.rps.toFixed(1)} req/s, p95 ${result.latencyMs.p95.toFixed(2)} ms, p99 ${result.latencyMs.p99.toFixed(2)} ms, failed ${(result.failedRate * 100).toFixed(2)}%\n`,
  };
}
