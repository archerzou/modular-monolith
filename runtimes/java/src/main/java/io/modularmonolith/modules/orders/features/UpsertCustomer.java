package io.modularmonolith.modules.orders.features;

import io.modularmonolith.common.AppException;
import io.modularmonolith.common.Clock;
import io.modularmonolith.common.domain.Result;
import io.modularmonolith.common.eventbus.IIntegrationEventHandler;
import io.modularmonolith.modules.orders.database.OrdersDb;
import io.modularmonolith.modules.orders.domain.customers.Customer;
import io.modularmonolith.modules.users.contracts.UserRegisteredIntegrationEvent;
import java.time.Instant;
import java.util.UUID;
import java.util.function.Function;

/** The UpsertCustomer use case: its request types, handler, endpoint and event handlers. */
public final class UpsertCustomer {
    private UpsertCustomer() {
    }

    public static record UpsertCustomerCommand(
            UUID customerId,
            String email,
            String firstName,
            String lastName,
            Instant occurredOnUtc) {
    }

    public static final class UpsertCustomerCommandHandler {
            private final Clock clock;
        private final OrdersDb uow;

        public UpsertCustomerCommandHandler(Clock clock, OrdersDb uow) {
            this.clock = clock;
            this.uow = uow;
        }
        public Result<Void> handle(UpsertCustomerCommand cmd) {
            return uow.inTransaction(() -> {
                // A profile update handled before this event is newer and is kept.
                uow.upsertProfile(
                        Customer.create(cmd.customerId(), cmd.email(), cmd.firstName(), cmd.lastName(), clock.utcNow()),
                        cmd.occurredOnUtc());
                return Result.success();
            });
        }
    }

    public static final class UserRegisteredIntegrationEventHandler
            implements IIntegrationEventHandler<UserRegisteredIntegrationEvent> {
        private final Function<UpsertCustomerCommand, Result<Void>> handler;

        public UserRegisteredIntegrationEventHandler(Function<UpsertCustomerCommand, Result<Void>> handler) {
            this.handler = handler;
        }

        @Override
        public Class<UserRegisteredIntegrationEvent> eventType() {
            return UserRegisteredIntegrationEvent.class;
        }

        @Override
        public void handle(UserRegisteredIntegrationEvent ev) {
            Result<Void> r = handler.apply(new UpsertCustomerCommand(
                    ev.userId(), ev.email(), ev.firstName(), ev.lastName(), ev.occurredOnUtc()));
            if (r.isFailure()) {
                throw new AppException("UpsertCustomerCommand", r.error());
            }
        }
    }
}
