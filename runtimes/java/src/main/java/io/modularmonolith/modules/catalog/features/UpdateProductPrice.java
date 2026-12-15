package io.modularmonolith.modules.catalog.features;

import io.modularmonolith.common.Clock;
import io.modularmonolith.common.ValidationSupport;
import io.modularmonolith.common.auth.RequirePermission;
import io.modularmonolith.common.domain.Result;
import io.modularmonolith.common.domain.ValidationDomainError;
import io.modularmonolith.common.eventbus.IEventBus;
import io.modularmonolith.common.outbox.IDomainEventHandler;
import io.modularmonolith.common.web.ApiResults;
import io.modularmonolith.modules.catalog.contracts.ProductPriceUpdatedIntegrationEvent;
import io.modularmonolith.modules.catalog.database.CatalogDb;
import io.modularmonolith.modules.catalog.domain.products.Product;
import io.modularmonolith.modules.catalog.domain.products.ProductErrors;
import io.modularmonolith.modules.catalog.domain.products.ProductPriceUpdatedDomainEvent;
import java.math.BigDecimal;
import java.util.Optional;
import java.util.UUID;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

/** The UpdateProductPrice use case: its request types, handler, endpoint and event handlers. */
public final class UpdateProductPrice {
    private UpdateProductPrice() {
    }

    public static final class ProductPriceUpdatedDomainEventHandler
            implements IDomainEventHandler<ProductPriceUpdatedDomainEvent> {
        private final IEventBus eventBus;

        public ProductPriceUpdatedDomainEventHandler(IEventBus eventBus) {
            this.eventBus = eventBus;
        }

        @Override
        public Class<ProductPriceUpdatedDomainEvent> eventType() {
            return ProductPriceUpdatedDomainEvent.class;
        }

        @Override
        public void handle(ProductPriceUpdatedDomainEvent ev) {
            eventBus.publish(new ProductPriceUpdatedIntegrationEvent(
                    ev.id(),
                    ev.occurredOnUtc(),
                    ev.productId(),
                    ev.sku(),
                    ev.previousUnitPrice(),
                    ev.newUnitPrice(),
                    ev.currency()));
        }
    }

    public static record UpdateProductPriceCommand(UUID productId, BigDecimal unitPrice) {
    }

    public static final class UpdateProductPriceCommandHandler {
            private final Clock clock;
        private final CatalogDb uow;

        public UpdateProductPriceCommandHandler(Clock clock, CatalogDb uow) {
            this.clock = clock;
            this.uow = uow;
        }
        public Result<Void> handle(UpdateProductPriceCommand cmd) {
            Optional<ValidationDomainError> err = ValidationSupport.create()
                    .notEmptyUuid("ProductId", cmd.productId())
                    .greaterThanZero("UnitPrice", cmd.unitPrice())
                    .build();
            if (err.isPresent()) {
                return Result.failure(err.get());
            }

            return uow.inTransaction(() -> {
                Optional<Product> opt = uow.getProductForUpdate(cmd.productId());
                if (opt.isEmpty()) {
                    return Result.failure(ProductErrors.notFound(cmd.productId()));
                }
                Product p = opt.get();
                Result<Void> res = p.updatePrice(cmd.unitPrice(), clock.utcNow());
                if (res.isFailure()) {
                    return res;
                }
                uow.update(p);
                return Result.success();
            });
        }
    }

    @RestController
    public static final class UpdateProductPriceEndpoint {
        public record SkuPricingBody(BigDecimal unitPrice) {
        }

        private final UpdateProductPriceCommandHandler updatePriceHandler;

        public UpdateProductPriceEndpoint(UpdateProductPriceCommandHandler updatePriceHandler) {
            this.updatePriceHandler = updatePriceHandler;
        }

        @PutMapping("/api/catalog/products/{id}/price")
        @RequirePermission("catalog:modify")
        public ResponseEntity<Object> amendPrice(@PathVariable("id") UUID id, @RequestBody SkuPricingBody body) {
            return ApiResults.noContent(updatePriceHandler.handle(new UpdateProductPriceCommand(id, body.unitPrice())));
        }
    }
}
