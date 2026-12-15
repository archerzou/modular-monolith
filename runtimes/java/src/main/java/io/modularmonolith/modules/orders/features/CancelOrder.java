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
import io.modularmonolith.modules.orders.contracts.OrderCancelledIntegrationEvent;
import io.modularmonolith.modules.orders.database.OrdersDb;
import io.modularmonolith.modules.orders.domain.orders.Order;
import io.modularmonolith.modules.orders.domain.orders.OrderCancelledDomainEvent;
import io.modularmonolith.modules.orders.domain.orders.OrderErrors;
import jakarta.servlet.http.HttpServletRequest;
import java.util.Optional;
import java.util.UUID;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

/** The CancelOrder use case: its request types, handler, endpoint and event handlers. */
public final class CancelOrder {
    private CancelOrder() {
    }

    public static record CancelOrderCommand(UUID orderId, String reason, UUID customerId) {
        public CancelOrderCommand(UUID orderId, String reason) {
            this(orderId, reason, null);
        }
    }

    public static final class CancelOrderCommandHandler {
            private final Clock clock;
        private final OrdersDb uow;

        public CancelOrderCommandHandler(Clock clock, OrdersDb uow) {
            this.clock = clock;
            this.uow = uow;
        }
        public Result<Void> handle(CancelOrderCommand cmd) {
            String reason = cmd.reason() != null ? cmd.reason() : "Cancelled via API";
            Optional<ValidationDomainError> err = ValidationSupport.create()
                    .notEmptyUuid("OrderId", cmd.orderId())
                    .maxLength("Reason", reason, 500)
                    .build();
            if (err.isPresent()) {
                return Result.failure(err.get());
            }
            return uow.inTransaction(() -> {
                Optional<Order> opt = uow.getOrderForUpdate(cmd.orderId());
                if (opt.isEmpty() || (cmd.customerId() != null && !cmd.customerId().equals(opt.get().customerId()))) {
                    return Result.failure(OrderErrors.notFound(cmd.orderId()));
                }
                Order order = opt.get();
                Result<Void> res = order.cancel(reason, clock.utcNow());
                if (res.isFailure()) {
                    return res;
                }
                uow.update(order);
                return Result.success();
            });
        }
    }

    public static final class OrderCancelledDomainEventHandler implements IDomainEventHandler<OrderCancelledDomainEvent> {
        private final IEventBus eventBus;

        public OrderCancelledDomainEventHandler(IEventBus eventBus) {
            this.eventBus = eventBus;
        }

        @Override
        public Class<OrderCancelledDomainEvent> eventType() {
            return OrderCancelledDomainEvent.class;
        }

        @Override
        public void handle(OrderCancelledDomainEvent ev) {
            eventBus.publish(new OrderCancelledIntegrationEvent(
                    ev.id(), ev.occurredOnUtc(), ev.orderId(), ev.orderNumber(), ev.reason()));
        }
    }

    @RestController
    public static final class CancelOrderEndpoint {
        public record CancelPayload(String reason) {
        }

        private final CancelOrderCommandHandler cancelOrderHandler;

        public CancelOrderEndpoint(CancelOrderCommandHandler cancelOrderHandler) {
            this.cancelOrderHandler = cancelOrderHandler;
        }

        @PostMapping("/api/orders/{id}/cancel")
        @RequirePermission("orders:create")
        public ResponseEntity<Object> cancel(
                HttpServletRequest req, @PathVariable UUID id, @RequestBody(required = false) CancelPayload payload) {
        IPermissionService.AuthenticatedUser caller = AppAuthContext.currentUser(req);
            String reason = payload != null && payload.reason() != null ? payload.reason() : "Cancelled via API";
            return ApiResults.noContent(cancelOrderHandler.handle(new CancelOrderCommand(
                    id, reason, caller.permissions().contains("orders:manage") ? null : caller.userId())));
        }
    }
}
