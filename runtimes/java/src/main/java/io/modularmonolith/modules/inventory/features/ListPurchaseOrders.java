package io.modularmonolith.modules.inventory.features;

import io.modularmonolith.common.PagedList;
import io.modularmonolith.common.auth.RequirePermission;
import io.modularmonolith.modules.inventory.database.InventoryReadQueries;
import io.modularmonolith.modules.inventory.database.PurchaseOrderResponse;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

/** The ListPurchaseOrders use case: its request types, handler, endpoint and event handlers. */
public final class ListPurchaseOrders {
    private ListPurchaseOrders() {
    }

    public static record ListPurchaseOrdersHandler(InventoryReadQueries queries) {
        public PagedList<PurchaseOrderResponse> handle(Integer page, Integer pageSize) {
            PagedList.Paging paging = PagedList.normalize(page, pageSize);
            int total = queries.countPurchaseOrders();
            return PagedList.of(queries.findPurchaseOrders(paging.pageSize(), paging.offset()), paging, total);
        }
    }

    @RestController
    public static final class ListPurchaseOrdersEndpoint {
        private final ListPurchaseOrdersHandler listPurchaseOrders;

        public ListPurchaseOrdersEndpoint(ListPurchaseOrdersHandler listPurchaseOrders) {
            this.listPurchaseOrders = listPurchaseOrders;
        }

        @GetMapping("/api/inventory/purchase-orders")
        @RequirePermission("inventory:modify")
        public PagedList<PurchaseOrderResponse> list(
                @RequestParam(required = false) Integer page,
                @RequestParam(required = false) Integer pageSize) {
            return listPurchaseOrders.handle(page, pageSize);
        }
    }
}
