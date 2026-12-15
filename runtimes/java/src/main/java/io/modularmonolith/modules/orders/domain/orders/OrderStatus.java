package io.modularmonolith.modules.orders.domain.orders;

public enum OrderStatus {
    PendingStock,
    Confirmed,
    Shipped,
    Delivered,
    StockRejected,
    Cancelled
}
