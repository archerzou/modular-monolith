package io.modularmonolith.modules.orders.features;

import io.modularmonolith.common.AppException;
import io.modularmonolith.common.Clock;
import io.modularmonolith.common.domain.Result;
import io.modularmonolith.common.eventbus.IIntegrationEventHandler;
import io.modularmonolith.modules.orders.database.OrdersDb;
import io.modularmonolith.modules.orders.domain.customers.Customer;
import io.modularmonolith.modules.users.contracts.UserProfileUpdatedIntegrationEvent;
import java.time.Instant;
import java.util.UUID;
import java.util.function.Function;

/** The UpdateCustomerProfile use case: its request types, handler, endpoint and event handlers. */
public final class UpdateCustomerProfile {
    private UpdateCustomerProfile() {
    }

    public static record UpdateCustomerProfileCommand(
            UUID customerId,
            String email,
            String firstName,
            String lastName,
            Instant occurredOnUtc) {
    }

    public static final class UpdateCustomerProfileCommandHandler {
        private final Clock clock;
        private final OrdersDb uow;

        public UpdateCustomerProfileCommandHandler(Clock clock, OrdersDb uow) {
            this.clock = clock;
            this.uow = uow;
        }
        public Result<Void> handle(UpdateCustomerProfileCommand cmd) {
            return uow.inTransaction(() -> {
                // Creates the customer when user-registered has not been handled yet; an older update is ignored.
                uow.upsertProfile(
                        Customer.create(cmd.customerId(), cmd.email(), cmd.firstName(), cmd.lastName(), clock.utcNow()),
                        cmd.occurredOnUtc());
                return Result.success();
            });
        }
    }

    public static final class UserProfileUpdatedIntegrationEventHandler
            implements IIntegrationEventHandler<UserProfileUpdatedIntegrationEvent> {
        private final Function<UpdateCustomerProfileCommand, Result<Void>> handler;

        public UserProfileUpdatedIntegrationEventHandler(Function<UpdateCustomerProfileCommand, Result<Void>> handler) {
            this.handler = handler;
        }

        @Override
        public Class<UserProfileUpdatedIntegrationEvent> eventType() {
            return UserProfileUpdatedIntegrationEvent.class;
        }

        @Override
        public void handle(UserProfileUpdatedIntegrationEvent ev) {
            Result<Void> r = handler.apply(new UpdateCustomerProfileCommand(
                    ev.userId(), ev.email(), ev.firstName(), ev.lastName(), ev.occurredOnUtc()));
            if (r.isFailure()) {
                throw new AppException("UpdateCustomerName", r.error());
            }
        }
    }
}
