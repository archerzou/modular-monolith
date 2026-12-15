package io.modularmonolith.modules.orders.features;

import io.modularmonolith.common.Clock;
import io.modularmonolith.common.ValidationSupport;
import io.modularmonolith.common.auth.AppAuthContext;
import io.modularmonolith.common.auth.IPermissionService;
import io.modularmonolith.common.auth.RequirePermission;
import io.modularmonolith.common.domain.Result;
import io.modularmonolith.common.domain.ValidationDomainError;
import io.modularmonolith.common.eventbus.IEventBus;
import io.modularmonolith.common.outbox.IDomainEventHandler;
import io.modularmonolith.common.web.ApiResults;
import io.modularmonolith.modules.catalog.contracts.ICatalogPublicApi;
import io.modularmonolith.modules.catalog.contracts.ProductSnapshot;
import io.modularmonolith.modules.orders.contracts.OrderLineItemContract;
import io.modularmonolith.modules.orders.contracts.OrderPlacedIntegrationEvent;
import io.modularmonolith.modules.orders.database.OrdersDb;
import io.modularmonolith.modules.orders.domain.customers.Customer;
import io.modularmonolith.modules.orders.domain.orders.Order;
import io.modularmonolith.modules.orders.domain.orders.OrderErrors;
import io.modularmonolith.modules.orders.domain.orders.OrderLineSnapshot;
import io.modularmonolith.modules.orders.domain.orders.OrderPlacedDomainEvent;
import jakarta.servlet.http.HttpServletRequest;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RestController;

/** The PlaceOrder use case: its request types, handler, endpoint and event handlers. */
public final class PlaceOrder {
    private PlaceOrder() {
    }

    public static final class OrderPlacedDomainEventHandler implements IDomainEventHandler<OrderPlacedDomainEvent> {
        private final IEventBus eventBus;

        public OrderPlacedDomainEventHandler(IEventBus eventBus) {
            this.eventBus = eventBus;
        }

        @Override
        public Class<OrderPlacedDomainEvent> eventType() {
            return OrderPlacedDomainEvent.class;
        }

        @Override
        public void handle(OrderPlacedDomainEvent ev) {
            List<OrderLineItemContract> items = ev.items().stream()
                    .map(i -> new OrderLineItemContract(
                            i.productId(), i.sku(), i.productName(), i.quantity(), i.unitPrice()))
                    .toList();
            eventBus.publish(new OrderPlacedIntegrationEvent(
                    ev.id(), ev.occurredOnUtc(), ev.orderId(), ev.orderNumber(),
                    ev.customerId(), ev.customerName(), ev.recipientName(), ev.customerEmail(),
                    ev.shippingStreet(), ev.shippingCity(), ev.shippingCountry(), ev.shippingPostalCode(),
                    items));
        }
    }

    public static record PlaceOrderCommand(
            UUID customerId,
            String fallbackEmail,
            String recipientName,
            String shippingStreet,
            String shippingCity,
            String shippingCountry,
            String shippingPostalCode,
            List<PlaceOrderLineRequest> items,
            String idempotencyKey) {
        public PlaceOrderCommand(
                UUID customerId,
                String fallbackEmail,
                String recipientName,
                String shippingStreet,
                String shippingCity,
                String shippingCountry,
                String shippingPostalCode,
                List<PlaceOrderLineRequest> items) {
            this(customerId, fallbackEmail, recipientName, shippingStreet, shippingCity, shippingCountry,
                    shippingPostalCode, items, null);
        }
    }

    public static final class PlaceOrderCommandHandler {
        /** The most lines one order can have, so a stock rejection and its saga stay bounded. */
        public static final int MAX_LINES = 100;

                private final ICatalogPublicApi catalogPublicApi;
        private final Clock clock;
        private final OrdersDb uow;

        public PlaceOrderCommandHandler(ICatalogPublicApi catalogPublicApi, Clock clock, OrdersDb uow) {
            this.catalogPublicApi = catalogPublicApi;
            this.clock = clock;
            this.uow = uow;
        }
        public Result<UUID> handle(PlaceOrderCommand cmd) {
            ValidationSupport v = ValidationSupport.create()
                    .notEmptyUuid("CustomerId", cmd.customerId())
                    .maxCodePoints("RecipientName", cmd.recipientName() == null ? null : cmd.recipientName().strip(), 200)
                    .notBlank("ShippingStreet", cmd.shippingStreet()).maxLength("ShippingStreet", cmd.shippingStreet(), 250)
                    .notBlank("ShippingCity", cmd.shippingCity()).maxLength("ShippingCity", cmd.shippingCity(), 100)
                    .notBlank("ShippingCountry", cmd.shippingCountry()).maxLength("ShippingCountry", cmd.shippingCountry(), 100)
                    .notBlank("ShippingPostalCode", cmd.shippingPostalCode()).maxLength("ShippingPostalCode", cmd.shippingPostalCode(), 30)
                    .notEmptyCollection("Items", cmd.items())
                    .maxLength("IdempotencyKey", cmd.idempotencyKey() == null ? "" : cmd.idempotencyKey().trim(), 100);
            if (cmd.items() != null && cmd.items().size() > MAX_LINES) {
                v.addError("Items.MaxLength", "An order can have at most " + MAX_LINES + " lines.");
            }
            if (cmd.items() != null) {
                for (int i = 0; i < cmd.items().size(); i++) {
                    PlaceOrderLineRequest line = cmd.items().get(i);
                    String item = "Items[" + i + "].";
                    if (line == null) {
                        v.addError(item + "ProductId.NotEmpty", "Order item must not be null.");
                    } else {
                        v.notEmptyUuid(item + "ProductId", line.productId())
                                .greaterThanZero(item + "Quantity", line.quantity())
                                .maxValue(item + "Quantity", line.quantity(), 10_000);
                    }
                }
            }
            Optional<ValidationDomainError> err = v.build();
            if (err.isPresent()) {
                return Result.failure(err.get());
            }

            // A retried request with the same key gets the order the first attempt placed.
            String key = (cmd.idempotencyKey() == null || cmd.idempotencyKey().isBlank()) ? null : cmd.idempotencyKey().trim();
            if (key != null) {
                Optional<UUID> existing = uow.findOrderIdByIdempotencyKey(cmd.customerId(), key);
                if (existing.isPresent()) {
                    return Result.success(existing.get());
                }
            }
            try {
                return place(cmd, key);
            } catch (DataIntegrityViolationException e) {
                if (key == null || !OrdersDb.isIdempotencyKeyConflict(e)) {
                    throw e;
                }
                // A concurrent retry with the same key placed the order first.
                return uow.findOrderIdByIdempotencyKey(cmd.customerId(), key)
                        .map(Result::success)
                        .orElseThrow(() -> e);
            }
        }

        private Result<UUID> place(PlaceOrderCommand cmd, String idempotencyKey) {
            Map<UUID, Integer> consolidated = new LinkedHashMap<>();
            for (PlaceOrderLineRequest req : cmd.items()) {
                consolidated.merge(req.productId(), req.quantity(), Integer::sum);
            }

            Map<UUID, ProductSnapshot> activeProducts =
                    catalogPublicApi.getActiveProductsByIds(consolidated.keySet());

            List<OrderLineSnapshot> snapshots = new ArrayList<>(consolidated.size());
            String currency = null;
            for (Map.Entry<UUID, Integer> entry : consolidated.entrySet()) {
                ProductSnapshot snap = activeProducts.get(entry.getKey());
                if (snap == null) {
                    return Result.failure(OrderErrors.productUnavailable(entry.getKey()));
                }
                if (currency == null) {
                    currency = snap.currency();
                } else if (!currency.equalsIgnoreCase(snap.currency())) {
                    return Result.failure(OrderErrors.MIXED_CURRENCIES);
                }
                snapshots.add(new OrderLineSnapshot(
                        snap.productId(), snap.sku(), snap.name(), entry.getValue(), snap.unitPrice()));
            }

            final String resolvedCurrency = currency != null ? currency : "USD";
            return uow.inTransaction(() -> {
                Instant now = clock.utcNow();
                Customer customer = uow.getCustomerById(cmd.customerId()).orElse(null);
                if (customer == null) {
                    if (cmd.fallbackEmail() == null || cmd.fallbackEmail().isBlank()) {
                        return Result.failure(OrderErrors.customerNotFound(cmd.customerId()));
                    }
                    String fallbackName = (cmd.recipientName() != null && !cmd.recipientName().isBlank())
                            ? cmd.recipientName()
                            : cmd.fallbackEmail().split("@")[0];
                    customer = Customer.create(cmd.customerId(), cmd.fallbackEmail(), fallbackName, "", now);
                    uow.insert(customer);
                }

                Result<Order> created = Order.create(
                        customer.id(),
                        customer.fullName(),
                        cmd.recipientName(),
                        customer.email(),
                        cmd.shippingStreet(),
                        cmd.shippingCity(),
                        cmd.shippingCountry(),
                        cmd.shippingPostalCode(),
                        resolvedCurrency,
                        snapshots,
                        now,
                        idempotencyKey);
                if (created.isFailure()) {
                    return Result.failure(created.error());
                }
                uow.insert(created.value());
                return Result.success(created.value().id());
            });
        }
    }

    public static record PlaceOrderLineRequest(UUID productId, int quantity) {
    }

    @RestController
    public static final class PlaceOrderEndpoint {
        public record OrderLinePayload(UUID productId, int quantity) {
        }

        public record PlaceOrderPayload(
                String recipientName,
                String shippingStreet,
                String shippingCity,
                String shippingCountry,
                String shippingPostalCode,
                List<OrderLinePayload> items) {
        }

        private final PlaceOrderCommandHandler placeOrderHandler;

        public PlaceOrderEndpoint(PlaceOrderCommandHandler placeOrderHandler) {
            this.placeOrderHandler = placeOrderHandler;
        }

        @PostMapping("/api/orders")
        @RequirePermission("orders:create")
        public ResponseEntity<Object> place(
                HttpServletRequest req,
                @RequestBody PlaceOrderPayload p,
                @RequestHeader(name = "Idempotency-Key", required = false) String idempotencyKey) {
        IPermissionService.AuthenticatedUser caller = AppAuthContext.currentUser(req);
            List<PlaceOrderLineRequest> lines = p.items() == null
                    ? List.of()
                    : p.items().stream()
                            .map(i -> i == null ? null : new PlaceOrderLineRequest(i.productId(), i.quantity()))
                            .toList();
            return placeOrderHandler.handle(new PlaceOrderCommand(
                            caller.userId(),
                            caller.email(),
                            p.recipientName(),
                            p.shippingStreet(),
                            p.shippingCity(),
                            p.shippingCountry(),
                            p.shippingPostalCode(),
                            lines,
                            idempotencyKey))
                    .match(
                            id -> ApiResults.created("/api/orders/" + id, Map.of("orderId", id)),
                            ApiResults::problem);
        }
    }
}
