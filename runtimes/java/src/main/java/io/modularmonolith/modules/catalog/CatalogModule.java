package io.modularmonolith.modules.catalog;

import io.modularmonolith.common.Clock;
import io.modularmonolith.common.PagedList;
import io.modularmonolith.common.domain.Result;
import io.modularmonolith.common.eventbus.IEventBus;
import io.modularmonolith.common.outbox.IDomainEventHandler;
import io.modularmonolith.modules.catalog.database.CatalogDb;
import io.modularmonolith.modules.catalog.database.CatalogReadQueries;
import io.modularmonolith.modules.catalog.features.CreateCategory.CreateCategoryCommand;
import io.modularmonolith.modules.catalog.features.CreateCategory.CreateCategoryCommandHandler;
import io.modularmonolith.modules.catalog.features.CreateProduct.CreateProductCommand;
import io.modularmonolith.modules.catalog.features.CreateProduct.CreateProductCommandHandler;
import io.modularmonolith.modules.catalog.features.DiscontinueProduct.DiscontinueProductCommand;
import io.modularmonolith.modules.catalog.features.DiscontinueProduct.DiscontinueProductCommandHandler;
import io.modularmonolith.modules.catalog.features.DiscontinueProduct.ProductDiscontinuedDomainEventHandler;
import io.modularmonolith.modules.catalog.features.GetCategories.CategoryResponse;
import io.modularmonolith.modules.catalog.features.GetCategories.GetCategoriesQuery;
import io.modularmonolith.modules.catalog.features.GetCategories.GetCategoriesQueryHandler;
import io.modularmonolith.modules.catalog.features.GetProductById.GetProductByIdQuery;
import io.modularmonolith.modules.catalog.features.GetProductById.GetProductByIdQueryHandler;
import io.modularmonolith.modules.catalog.features.GetProductById.ProductResponse;
import io.modularmonolith.modules.catalog.features.PublishProduct.ProductPublishedDomainEventHandler;
import io.modularmonolith.modules.catalog.features.PublishProduct.PublishProductCommand;
import io.modularmonolith.modules.catalog.features.PublishProduct.PublishProductCommandHandler;
import io.modularmonolith.modules.catalog.features.SearchProducts.SearchProductsQuery;
import io.modularmonolith.modules.catalog.features.SearchProducts.SearchProductsQueryHandler;
import io.modularmonolith.modules.catalog.features.UpdateProductDetails.UpdateProductDetailsCommand;
import io.modularmonolith.modules.catalog.features.UpdateProductDetails.UpdateProductDetailsCommandHandler;
import io.modularmonolith.modules.catalog.features.UpdateProductPrice.ProductPriceUpdatedDomainEventHandler;
import io.modularmonolith.modules.catalog.features.UpdateProductPrice.UpdateProductPriceCommand;
import io.modularmonolith.modules.catalog.features.UpdateProductPrice.UpdateProductPriceCommandHandler;
import java.math.BigDecimal;
import java.util.List;
import java.util.UUID;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

public final class CatalogModule {
    private static final Logger LOG = LoggerFactory.getLogger(CatalogModule.class);

    private final CreateCategoryCommandHandler createCategoryHandler;
    private final GetCategoriesQueryHandler getCategoriesHandler;
    private final CreateProductCommandHandler createProductHandler;
    private final PublishProductCommandHandler publishProductHandler;
    private final UpdateProductDetailsCommandHandler updateDetailsHandler;
    private final UpdateProductPriceCommandHandler updatePriceHandler;
    private final DiscontinueProductCommandHandler discontinueProductHandler;
    private final GetProductByIdQueryHandler getProductByIdHandler;
    private final SearchProductsQueryHandler searchProductsHandler;
    private final List<IDomainEventHandler<?>> domainEventHandlers;

    public CatalogModule(CatalogReadQueries readQueries, Clock clock, CatalogDb uow, IEventBus eventBus) {
        this.createCategoryHandler = new CreateCategoryCommandHandler(clock, uow);
        this.getCategoriesHandler = new GetCategoriesQueryHandler(readQueries);
        this.createProductHandler = new CreateProductCommandHandler(clock, uow);
        this.publishProductHandler = new PublishProductCommandHandler(clock, uow);
        this.updateDetailsHandler = new UpdateProductDetailsCommandHandler(clock, uow);
        this.updatePriceHandler = new UpdateProductPriceCommandHandler(clock, uow);
        this.discontinueProductHandler = new DiscontinueProductCommandHandler(clock, uow);
        this.getProductByIdHandler = new GetProductByIdQueryHandler(readQueries);
        this.searchProductsHandler = new SearchProductsQueryHandler(readQueries);
        this.domainEventHandlers = List.of(
                new ProductPublishedDomainEventHandler(eventBus),
                new ProductPriceUpdatedDomainEventHandler(eventBus),
                new ProductDiscontinuedDomainEventHandler(eventBus));
    }

    public Result<UUID> createCategory(CreateCategoryCommand cmd) {
        return createCategoryHandler.handle(cmd);
    }

    public Result<List<CategoryResponse>> getCategories() {
        return getCategoriesHandler.handle(new GetCategoriesQuery());
    }

    public Result<UUID> createProduct(CreateProductCommand cmd) {
        return createProductHandler.handle(cmd);
    }

    public Result<Void> publishProduct(PublishProductCommand cmd) {
        return publishProductHandler.handle(cmd);
    }

    public Result<Void> updateDetails(UpdateProductDetailsCommand cmd) {
        return updateDetailsHandler.handle(cmd);
    }

    public Result<Void> updatePrice(UpdateProductPriceCommand cmd) {
        return updatePriceHandler.handle(cmd);
    }

    public Result<Void> discontinueProduct(DiscontinueProductCommand cmd) {
        return discontinueProductHandler.handle(cmd);
    }

    public Result<ProductResponse> getProductById(UUID productId) {
        return getProductByIdHandler.handle(new GetProductByIdQuery(productId));
    }

    public Result<PagedList<ProductResponse>> searchProducts(SearchProductsQuery q) {
        return searchProductsHandler.handle(q);
    }

    public List<IDomainEventHandler<?>> domainEventHandlers() {
        return domainEventHandlers;
    }

    public CreateCategoryCommandHandler createCategoryHandler() {
        return createCategoryHandler;
    }

    public CreateProductCommandHandler createProductHandler() {
        return createProductHandler;
    }

    public DiscontinueProductCommandHandler discontinueProductHandler() {
        return discontinueProductHandler;
    }

    public GetCategoriesQueryHandler getCategoriesHandler() {
        return getCategoriesHandler;
    }

    public GetProductByIdQueryHandler getProductByIdHandler() {
        return getProductByIdHandler;
    }

    public PublishProductCommandHandler publishProductHandler() {
        return publishProductHandler;
    }

    public SearchProductsQueryHandler searchProductsHandler() {
        return searchProductsHandler;
    }

    public UpdateProductDetailsCommandHandler updateDetailsHandler() {
        return updateDetailsHandler;
    }

    public UpdateProductPriceCommandHandler updatePriceHandler() {
        return updatePriceHandler;
    }

    /** Seeds the demo categories and products once; the host calls this when demo data is enabled. */
    public void seedDemoCatalog() {
        Result<List<CategoryResponse>> existing = getCategories();
        if (existing.isSuccess() && !existing.value().isEmpty()) {
            return;
        }

        LOG.info("Seeding initial B2B catalog and warehouse stock...");
        Result<UUID> computeCat = createCategory(new CreateCategoryCommand("compute-nodes", "Compute & Rack Nodes", "High-density rack servers and AI inference blade units."));
        Result<UUID> networkCat = createCategory(new CreateCategoryCommand("optical-networking", "Optical Networking", "Top-of-rack switches, transceivers, and low-latency interconnects."));
        Result<UUID> edgeCat = createCategory(new CreateCategoryCommand("industrial-edge", "Industrial Edge Gateways", "Ruggedized telemetry gateways and DIN-rail sensor controllers."));

        if (computeCat.isSuccess()) {
            createProduct(new CreateProductCommand(
                    computeCat.value(), "SRV-BLADE-X2", "Rackmount Blade Server X2 (64-Core)",
                    "Dual-socket 2U rackmount compute node with redundant NVMe bays.",
                    new BigDecimal("4250.00"), "USD", 14800, true));
            createProduct(new CreateProductCommand(
                    computeCat.value(), "GPU-MOD-H200", "Tensor Accelerator Module 141GB",
                    "High-bandwidth PCIe Gen5 inference accelerator card — scarce allocation.",
                    new BigDecimal("8900.00"), "USD", 3200, true));
        }
        if (networkCat.isSuccess()) {
            createProduct(new CreateProductCommand(
                    networkCat.value(), "SW-TOR-400G", "32-Port 400GbE Top-of-Rack Switch",
                    "Non-blocking L2/L3 spine-leaf optical switch with redundant PSUs.",
                    new BigDecimal("6100.00"), "USD", 9400, true));
            createProduct(new CreateProductCommand(
                    networkCat.value(), "OPT-QSFP-DD", "400G QSFP-DD Optical Transceiver",
                    "Single-mode 2km optical transceiver module for data center fabrics.",
                    new BigDecimal("390.00"), "USD", 180, true));
        }
        if (edgeCat.isSuccess()) {
            createProduct(new CreateProductCommand(
                    edgeCat.value(), "EDG-GW-PRO", "Rugged Industrial Telemetry Gateway",
                    "IP67 fanless edge controller with dual LTE/5G uplink and Modbus/OPC-UA.",
                    new BigDecimal("1150.00"), "USD", 2100, true));
            createProduct(new CreateProductCommand(
                    edgeCat.value(), "EDG-NPU-MINI", "Compact Vision Edge Unit (Draft)",
                    "Next-generation DIN-rail optical inspection unit awaiting final QA sign-off.",
                    new BigDecimal("780.00"), "USD", 950, false));
        }
    }
}
