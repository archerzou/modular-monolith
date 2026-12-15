package io.modularmonolith.modules.catalog;

import io.modularmonolith.common.Clock;
import io.modularmonolith.common.ModuleSchemaMigration;
import io.modularmonolith.common.RegisteredModuleSchema;
import io.modularmonolith.common.eventbus.IEventBus;
import io.modularmonolith.common.outbox.ModuleOutboxSupport;
import io.modularmonolith.common.outbox.OutboxActivityTracker;
import io.modularmonolith.common.outbox.OutboxOptions;
import io.modularmonolith.common.outbox.OutboxProcessor;
import io.modularmonolith.common.outbox.OutboxSerializer;
import io.modularmonolith.common.outbox.OutboxWakeupSignal;
import io.modularmonolith.modules.catalog.contracts.ICatalogPublicApi;
import io.modularmonolith.modules.catalog.database.CatalogDb;
import io.modularmonolith.modules.catalog.database.CatalogPublicApiJdbc;
import io.modularmonolith.modules.catalog.database.CatalogReadQueries;
import io.modularmonolith.modules.catalog.database.CatalogSchemaMigration;
import io.modularmonolith.modules.catalog.domain.products.ProductDiscontinuedDomainEvent;
import io.modularmonolith.modules.catalog.domain.products.ProductPriceUpdatedDomainEvent;
import io.modularmonolith.modules.catalog.domain.products.ProductPublishedDomainEvent;
import io.modularmonolith.modules.catalog.features.CreateCategory.CreateCategoryCommandHandler;
import io.modularmonolith.modules.catalog.features.CreateProduct.CreateProductCommandHandler;
import io.modularmonolith.modules.catalog.features.DiscontinueProduct.DiscontinueProductCommandHandler;
import io.modularmonolith.modules.catalog.features.GetCategories.GetCategoriesQueryHandler;
import io.modularmonolith.modules.catalog.features.GetProductById.GetProductByIdQueryHandler;
import io.modularmonolith.modules.catalog.features.PublishProduct.PublishProductCommandHandler;
import io.modularmonolith.modules.catalog.features.SearchProducts.SearchProductsQueryHandler;
import io.modularmonolith.modules.catalog.features.UpdateProductDetails.UpdateProductDetailsCommandHandler;
import io.modularmonolith.modules.catalog.features.UpdateProductPrice.UpdateProductPriceCommandHandler;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.support.TransactionTemplate;

@Configuration
public class CatalogModuleConfiguration {

    @Bean
    public RegisteredModuleSchema catalogModuleSchema() {
        return new RegisteredModuleSchema("Catalog", "catalog", "CatalogDbContext");
    }

    @Bean
    public ModuleSchemaMigration catalogSchemaMigration(JdbcTemplate jdbcTemplate) {
        return new CatalogSchemaMigration(jdbcTemplate);
    }

    @Bean
    public OutboxWakeupSignal catalogOutboxSignal() {
        return new OutboxWakeupSignal();
    }

    @Bean
    public ICatalogPublicApi catalogPublicApi(JdbcTemplate jdbcTemplate) {
        return new CatalogPublicApiJdbc(jdbcTemplate);
    }

    @Bean
    public CatalogModule catalogApplicationFacade(
            JdbcTemplate jdbcTemplate,
            TransactionTemplate transactionTemplate,
            OutboxSerializer outboxSerializer,
            OutboxWakeupSignal catalogOutboxSignal,
            Clock dateTimeProvider,
            IEventBus eventBus) {
        outboxSerializer.registerDomainEvent(ProductPublishedDomainEvent.class);
        outboxSerializer.registerDomainEvent(ProductPriceUpdatedDomainEvent.class);
        outboxSerializer.registerDomainEvent(ProductDiscontinuedDomainEvent.class);

        ModuleOutboxSupport outboxSupport = new ModuleOutboxSupport(
                jdbcTemplate, outboxSerializer, catalogOutboxSignal, CatalogSchemaMigration.SCHEMA);

        return new CatalogModule(
                new CatalogReadQueries(jdbcTemplate, transactionTemplate),
                dateTimeProvider,
                new CatalogDb(jdbcTemplate, transactionTemplate, outboxSupport),
                eventBus);
    }

    @Bean(destroyMethod = "close")
    public OutboxProcessor catalogOutboxWorker(
            OutboxOptions outboxOptions,
            JdbcTemplate jdbcTemplate,
            TransactionTemplate transactionTemplate,
            OutboxWakeupSignal catalogOutboxSignal,
            OutboxSerializer outboxSerializer,
            OutboxActivityTracker activityTracker,
            CatalogModule catalogFacade) {
        return new OutboxProcessor(
                CatalogSchemaMigration.SCHEMA,
                "CatalogDbContext",
                jdbcTemplate,
                transactionTemplate,
                catalogOutboxSignal,
                outboxSerializer,
                activityTracker,
                outboxOptions,
                catalogFacade.domainEventHandlers());
    }

    @Bean
    public CreateCategoryCommandHandler catalogCreateCategoryHandler(CatalogModule module) {
        return module.createCategoryHandler();
    }

    @Bean
    public CreateProductCommandHandler catalogCreateProductHandler(CatalogModule module) {
        return module.createProductHandler();
    }

    @Bean
    public DiscontinueProductCommandHandler catalogDiscontinueProductHandler(CatalogModule module) {
        return module.discontinueProductHandler();
    }

    @Bean
    public GetCategoriesQueryHandler catalogGetCategoriesHandler(CatalogModule module) {
        return module.getCategoriesHandler();
    }

    @Bean
    public GetProductByIdQueryHandler catalogGetProductByIdHandler(CatalogModule module) {
        return module.getProductByIdHandler();
    }

    @Bean
    public PublishProductCommandHandler catalogPublishProductHandler(CatalogModule module) {
        return module.publishProductHandler();
    }

    @Bean
    public SearchProductsQueryHandler catalogSearchProductsHandler(CatalogModule module) {
        return module.searchProductsHandler();
    }

    @Bean
    public UpdateProductDetailsCommandHandler catalogUpdateDetailsHandler(CatalogModule module) {
        return module.updateDetailsHandler();
    }

    @Bean
    public UpdateProductPriceCommandHandler catalogUpdatePriceHandler(CatalogModule module) {
        return module.updatePriceHandler();
    }
}
