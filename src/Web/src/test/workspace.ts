import { vi } from 'vitest';
import type {
  ArchitectureSnapshot,
  AuthSession,
  Category,
  DemoPersona,
  Order,
  OrdersOverview,
  Product,
  ReadinessReport,
  Shipment,
  StockItem,
  StockMovement
} from '../api';


export const SESSION_KEY = 'modular_monolith_auth_session_v1';

const DEMO_PERSONAS: DemoPersona[] = [
  {
    label: 'Ops Admin',
    role: 'Admin',
    email: 'admin@example.com',
    password: 'AdminPassword123!',
    firstName: 'Elena',
    lastName: 'Vance',
    summary: 'Full platform administrator'
  },
  {
    label: 'Warehouse Lead',
    role: 'Warehouse',
    email: 'warehouse@example.com',
    password: 'WarehousePassword123!',
    firstName: 'Marcus',
    lastName: 'Cole',
    summary: 'Inventory & shipments operations'
  },
  {
    label: 'B2B Buyer',
    role: 'Customer',
    email: 'customer@example.com',
    password: 'CustomerPassword123!',
    firstName: 'Liam',
    lastName: 'OConnor',
    summary: 'B2B order placement'
  }
];

export const ADMIN_SESSION: AuthSession = {
  accessToken: 'admin-jwt-token',
  userId: 'usr-admin',
  email: 'admin@example.com',
  firstName: 'Elena',
  lastName: 'Vance',
  roles: ['Admin'],
  permissions: ['catalog:modify','inventory:read','inventory:modify','orders:read','orders:create','shipments:read','shipments:manage','system:read']
};

const WAREHOUSE_SESSION: AuthSession = {
  accessToken: 'warehouse-jwt-token',
  userId: 'usr-warehouse',
  email: 'warehouse@example.com',
  firstName: 'Marcus',
  lastName: 'Cole',
  roles: ['Warehouse'],
  permissions: ['inventory:read','inventory:modify','shipments:read','shipments:manage']
};

const CUSTOMER_SESSION: AuthSession = {
  accessToken: 'customer-jwt-token',
  userId: 'usr-customer',
  email: 'customer@example.com',
  firstName: 'Liam',
  lastName: 'OConnor',
  roles: ['Customer'],
  permissions: ['orders:read','orders:create']
};

const CATEGORIES: Category[] = [
  {
    id: 'cat-1',
    slug: 'compute',
    name: 'Compute Nodes',
    description: 'Edge and rack servers',
    productCount: 3,
    createdAtUtc: '2026-01-01T00:00:00Z'
  },
  {
    id: 'cat-2',
    slug: 'networking',
    name: 'Networking',
    description: 'High-speed switches',
    productCount: 1,
    createdAtUtc: '2026-01-02T00:00:00Z'
  }
];

const PRODUCTS: Product[] = [
  {
    id: 'prod-1',
    categoryId: 'cat-1',
    categoryName: 'Compute Nodes',
    sku: 'SKU-GPU-1',
    name: 'Tensor GPU Rack',
    description: '8x H200 cluster node',
    unitPrice: 4500,
    currency: 'USD',
    weightGrams: 9000,
    status: 'Active',
    createdAtUtc: '2026-01-01T00:00:00Z',
    updatedAtUtc: '2026-01-01T00:00:00Z'
  },
  {
    id: 'prod-2',
    categoryId: 'cat-1',
    categoryName: 'Compute Nodes',
    sku: 'SKU-DRAFT-2',
    name: 'Quantum Prototype',
    description: 'Unpublished draft hardware',
    unitPrice: 1200,
    currency: 'USD',
    weightGrams: 3000,
    status: 'Draft',
    createdAtUtc: '2026-01-02T00:00:00Z',
    updatedAtUtc: '2026-01-02T00:00:00Z'
  },
  {
    id: 'prod-3',
    categoryId: 'cat-1',
    categoryName: 'Compute Nodes',
    sku: 'SKU-OLD-3',
    name: 'Legacy Blade G1',
    description: 'End of life blade',
    unitPrice: 800,
    currency: 'USD',
    weightGrams: 4000,
    status: 'Discontinued',
    createdAtUtc: '2026-01-03T00:00:00Z',
    updatedAtUtc: '2026-01-03T00:00:00Z'
  },
  {
    id: 'prod-4',
    categoryId: 'cat-2',
    categoryName: 'Networking',
    sku: 'SKU-NET-4',
    name: '400G Leaf Switch',
    description: 'Low-latency ToR switch',
    unitPrice: 2200,
    currency: 'USD',
    weightGrams: 5500,
    status: 'Active',
    createdAtUtc: '2026-01-04T00:00:00Z',
    updatedAtUtc: '2026-01-04T00:00:00Z'
  }
];

const STOCK_ITEMS: StockItem[] = [
  {
    id: 'stk-1',
    productId: 'prod-1',
    sku: 'SKU-GPU-1',
    productName: 'Tensor GPU Rack',
    quantityOnHand: 4,
    quantityReserved: 1,
    availableQuantity: 3,
    reorderThreshold: 5,
    isLowStock: true,
    isDiscontinued: false,
    updatedAtUtc: '2026-01-05T00:00:00Z'
  },
  {
    id: 'stk-3',
    productId: 'prod-3',
    sku: 'SKU-OLD-3',
    productName: 'Legacy Blade G1',
    quantityOnHand: 2,
    quantityReserved: 0,
    availableQuantity: 2,
    reorderThreshold: 1,
    isLowStock: false,
    isDiscontinued: true,
    updatedAtUtc: '2026-01-05T00:00:00Z'
  },
  {
    id: 'stk-4',
    productId: 'prod-4',
    sku: 'SKU-NET-4',
    productName: '400G Leaf Switch',
    quantityOnHand: 25,
    quantityReserved: 2,
    availableQuantity: 23,
    reorderThreshold: 5,
    isLowStock: false,
    isDiscontinued: false,
    updatedAtUtc: '2026-01-05T00:00:00Z'
  }
];

const STOCK_MOVEMENTS: StockMovement[] = [
  {
    id: 'mov-1',
    productId: 'prod-1',
    sku: 'SKU-GPU-1',
    movementType: 'Restock',
    quantityDelta: 10,
    reference: 'Initial warehouse load',
    occurredAtUtc: '2026-01-05T01:00:00Z'
  },
  {
    id: 'mov-2',
    productId: 'prod-1',
    sku: 'SKU-GPU-1',
    movementType: 'Reservation',
    quantityDelta: -2,
    reference: 'ORD-1001',
    occurredAtUtc: '2026-01-05T02:00:00Z'
  }
];

const ORDERS: Order[] = [
  {
    id: 'ord-1',
    orderNumber: 'ORD-1001',
    customerId: 'usr-customer',
    customerName: 'Acme Corp',
    customerEmail: 'customer@example.com',
    shippingStreet: '100 Main St',
    shippingCity: 'Austin',
    shippingCountry: 'USA',
    shippingPostalCode: '78701',
    currency: 'USD',
    totalAmount: 9000,
    status: 'Confirmed',
    createdAtUtc: '2026-01-06T00:00:00Z',
    updatedAtUtc: '2026-01-06T00:01:00Z',
    items: [
      {
        id: 'oi-1',
        productId: 'prod-1',
        sku: 'SKU-GPU-1',
        productName: 'Tensor GPU Rack',
        quantity: 2,
        unitPrice: 4500,
        lineTotal: 9000
      }
    ]
  },
  {
    id: 'ord-2',
    orderNumber: 'ORD-1002',
    customerId: 'usr-customer',
    customerName: 'Acme Labs',
    customerEmail: 'customer@example.com',
    shippingStreet: '200 Congress Ave',
    shippingCity: 'Seattle',
    shippingCountry: 'USA',
    shippingPostalCode: '98101',
    currency: 'USD',
    totalAmount: 2200,
    status: 'Shipped',
    carrier: 'FedEx',
    trackingCode: 'FX-88291',
    createdAtUtc: '2026-01-06T01:00:00Z',
    updatedAtUtc: '2026-01-06T02:00:00Z',
    items: [
      {
        id: 'oi-2',
        productId: 'prod-4',
        sku: 'SKU-NET-4',
        productName: '400G Leaf Switch',
        quantity: 1,
        unitPrice: 2200,
        lineTotal: 2200
      }
    ]
  },
  {
    id: 'ord-3',
    orderNumber: 'ORD-1003',
    customerId: 'usr-customer',
    customerName: 'Nova AI',
    customerEmail: 'customer@example.com',
    shippingStreet: '300 Market St',
    shippingCity: 'San Francisco',
    shippingCountry: 'USA',
    shippingPostalCode: '94105',
    currency: 'USD',
    totalAmount: 4500,
    status: 'StockRejected',
    rejectionReason: 'Insufficient inventory for SKU-GPU-1',
    createdAtUtc: '2026-01-06T02:00:00Z',
    updatedAtUtc: '2026-01-06T02:05:00Z',
    items: [
      {
        id: 'oi-3',
        productId: 'prod-1',
        sku: 'SKU-GPU-1',
        productName: 'Tensor GPU Rack',
        quantity: 1,
        unitPrice: 4500,
        lineTotal: 4500
      }
    ]
  },
  {
    id: 'ord-4',
    orderNumber: 'ORD-1004',
    customerId: 'usr-customer',
    customerName: 'Helios',
    customerEmail: 'customer@example.com',
    shippingStreet: '400 First St',
    shippingCity: 'Denver',
    shippingCountry: 'USA',
    shippingPostalCode: '80202',
    currency: 'USD',
    totalAmount: 2200,
    status: 'PendingStock',
    createdAtUtc: '2026-01-06T03:00:00Z',
    updatedAtUtc: '2026-01-06T03:00:00Z',
    items: []
  },
  {
    id: 'ord-5',
    orderNumber: 'ORD-1005',
    customerId: 'usr-customer',
    customerName: 'Vertex',
    customerEmail: 'customer@example.com',
    shippingStreet: '500 Pine St',
    shippingCity: 'Boston',
    shippingCountry: 'USA',
    shippingPostalCode: '02108',
    currency: 'USD',
    totalAmount: 4400,
    status: 'Delivered',
    createdAtUtc: '2026-01-06T04:00:00Z',
    updatedAtUtc: '2026-01-06T05:00:00Z',
    items: []
  },
  {
    id: 'ord-6',
    orderNumber: 'ORD-1006',
    customerId: 'usr-customer',
    customerName: 'Echo Systems',
    customerEmail: 'customer@example.com',
    shippingStreet: '600 Oak St',
    shippingCity: 'Chicago',
    shippingCountry: 'USA',
    shippingPostalCode: '60601',
    currency: 'USD',
    totalAmount: 2200,
    status: 'Cancelled',
    createdAtUtc: '2026-01-06T05:00:00Z',
    updatedAtUtc: '2026-01-06T05:10:00Z',
    items: []
  }
];

const ORDERS_OVERVIEW: OrdersOverview = {
  totalOrders: 6,
  pendingStockCount: 1,
  confirmedCount: 1,
  shippedCount: 1,
  deliveredCount: 1,
  rejectedOrCancelledCount: 2,
  confirmedRevenue: 15600
};

const SHIPMENTS: Shipment[] = [
  {
    id: 'shp-1',
    shipmentNumber: 'SHP-5001',
    orderId: 'ord-1',
    orderNumber: 'ORD-1001',
    recipientName: 'Acme Corp',
    shippingStreet: '100 Main St',
    shippingCity: 'Austin',
    shippingCountry: 'USA',
    shippingPostalCode: '78701',
    status: 'Pending',
    createdAtUtc: '2026-01-06T00:02:00Z',
    items: [
      { id: 'si-1', productId: 'prod-1', sku: 'SKU-GPU-1', productName: 'Tensor GPU Rack', quantity: 2 }
    ]
  },
  {
    id: 'shp-2',
    shipmentNumber: 'SHP-5002',
    orderId: 'ord-2',
    orderNumber: 'ORD-1002',
    recipientName: 'Acme Labs',
    shippingStreet: '200 Congress Ave',
    shippingCity: 'Seattle',
    shippingCountry: 'USA',
    shippingPostalCode: '98101',
    status: 'Picking',
    createdAtUtc: '2026-01-06T00:05:00Z',
    items: []
  },
  {
    id: 'shp-3',
    shipmentNumber: 'SHP-5003',
    orderId: 'ord-4',
    orderNumber: 'ORD-1004',
    recipientName: 'Helios',
    shippingStreet: '400 First St',
    shippingCity: 'Denver',
    shippingCountry: 'USA',
    shippingPostalCode: '80202',
    status: 'Packed',
    createdAtUtc: '2026-01-06T00:10:00Z',
    items: []
  },
  {
    id: 'shp-4',
    shipmentNumber: 'SHP-5004',
    orderId: 'ord-5',
    orderNumber: 'ORD-1005',
    recipientName: 'Vertex',
    shippingStreet: '500 Pine St',
    shippingCity: 'Boston',
    shippingCountry: 'USA',
    shippingPostalCode: '02108',
    status: 'Dispatched',
    carrier: 'UPS Air',
    trackingCode: 'UPS-7712',
    createdAtUtc: '2026-01-06T00:15:00Z',
    items: []
  },
  {
    id: 'shp-5',
    shipmentNumber: 'SHP-5005',
    orderId: 'ord-6',
    orderNumber: 'ORD-1006',
    recipientName: 'Echo Systems',
    shippingStreet: '600 Oak St',
    shippingCity: 'Chicago',
    shippingCountry: 'USA',
    shippingPostalCode: '60601',
    status: 'Delivered',
    carrier: 'DHL Express',
    trackingCode: 'DHL-3301',
    createdAtUtc: '2026-01-06T00:20:00Z',
    items: []
  }
];

const ARCHITECTURE: ArchitectureSnapshot = {
  authentication: { mode: 'LocalJwt', authorizationModel: 'In-App RBAC' },
  service: 'Modular Monolith',
  runtime: 'Rust 1.90',
  databaseEngine: 'PostgreSQL 18',
  messagingTransport: 'Bounded Channels',
  modules: [
    { moduleName: 'Users', schemaName: 'users', dbContext: 'UsersDbContext' },
    { moduleName: 'Catalog', schemaName: 'catalog', dbContext: 'CatalogDbContext' }
  ],
  eventBus: {
    totalPublished: 42,
    totalDelivered: 40,
    totalRetried: 1,
    totalDeadLettered: 0,
    activeInFlight: 0,
    subscriptions: [
      {
        topicName: 'order-placed',
        eventTypeName: 'OrderPlacedIntegrationEvent',
        subscriptionName: 'inventory.order-placed',
        handlerTypeName: 'OrderPlacedHandler',
        pendingMessages: 0,
        deliveredCount: 18,
        retriedCount: 0,
        deadLetteredCount: 0
      }
    ],
    deadLetters: []
  }
};

const READINESS: ReadinessReport = {
  status: 'Healthy',
  totalDurationMs: 12,
  checks: [
    { name: 'users', status: 'Healthy', durationMs: 2 },
    { name: 'catalog', status: 'Healthy', durationMs: 2 },
    { name: 'inventory', status: 'Healthy', durationMs: 2 },
    { name: 'orders', status: 'Healthy', durationMs: 3 },
    { name: 'shipments', status: 'Healthy', durationMs: 3 }
  ]
};

export function pagedResponse<T>(items: T[]): Response {
  return jsonResponse({
    items,
    page: 1,
    pageSize: 100,
    totalCount: items.length,
    hasNextPage: false,
    hasPreviousPage: false
  });
}

export function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: vi.fn().mockResolvedValue(body)
  } as unknown as Response;
}

type RouteOverride = (url: string, init?: RequestInit) => Response | Promise<Response> | undefined;

export function installFetchMock(override?: RouteOverride) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const method = init?.method ?? 'GET';

    if (override) {
      const custom = await override(url, init);
      if (custom) return custom;
    }

    if (url === '/api/system/demo-personas') return jsonResponse(DEMO_PERSONAS);
    if (url === '/api/system/architecture') return jsonResponse(ARCHITECTURE);
    if (url === '/ready') return jsonResponse(READINESS);

    if (url === '/api/users/login' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { email?: string };
      if (body.email === WAREHOUSE_SESSION.email) return jsonResponse(WAREHOUSE_SESSION);
      if (body.email === CUSTOMER_SESSION.email) return jsonResponse(CUSTOMER_SESSION);
      return jsonResponse(ADMIN_SESSION);
    }

    if (url.startsWith('/api/inventory/purchase-orders?') && method === 'GET') return pagedResponse([]);
    if (url === '/api/catalog/categories') return jsonResponse(CATEGORIES);
    if (url.startsWith('/api/catalog/products?')) {
      return jsonResponse({
        items: PRODUCTS,
        page: 1,
        pageSize: 50,
        totalCount: PRODUCTS.length,
        hasNextPage: false,
        hasPreviousPage: false
      });
    }
    if (url === '/api/catalog/products' && method === 'POST') {
      return jsonResponse({ productId: 'prod-new-1' }, 201);
    }
    if (url.match(/^\/api\/catalog\/products\/[^/]+\/(publish|price|discontinue)$/)) {
      return jsonResponse(null, 204);
    }

    if (url.startsWith('/api/inventory/stock?')) return pagedResponse(STOCK_ITEMS);
    if (url.match(/^\/api\/inventory\/stock\/[^/]+\/(restock|adjust)$/) && (method === 'POST' || method === 'PUT')) {
      return jsonResponse(null, 204);
    }
    if (url.startsWith('/api/inventory/movements')) return jsonResponse(STOCK_MOVEMENTS);

    if (url.startsWith('/api/orders?')) {
      return jsonResponse({
        items: ORDERS,
        page: 1,
        pageSize: 50,
        totalCount: ORDERS.length,
        hasNextPage: false,
        hasPreviousPage: false
      });
    }
    if (url === '/api/orders/overview') return jsonResponse(ORDERS_OVERVIEW);
    if (url === '/api/orders' && method === 'POST') {
      return jsonResponse({ orderId: 'ord-created-1' }, 201);
    }
    if (url.match(/^\/api\/orders\/[^/]+\/cancel$/) && method === 'POST') {
      return jsonResponse(null, 204);
    }
    if (url.match(/^\/api\/orders\/[^/]+$/) && method === 'GET') {
      return jsonResponse({
        ...ORDERS[0],
        id: url.split('/').pop()!,
        orderNumber: 'ORD-NEW-1',
        status: 'Confirmed'
      });
    }

    if (url.startsWith('/api/shipments?') && method === 'GET') return pagedResponse(SHIPMENTS);
    if (url.match(/^\/api\/shipments\/[^/]+\/(start-picking|pack|dispatch|deliver)$/)) {
      return jsonResponse(null, 204);
    }

    return jsonResponse({ detail: `Unhandled mock route: ${method} ${url}` }, 404);
  });

  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}
