package io.modularmonolith.modules.orders.domain.orders;

import io.modularmonolith.common.domain.Entity;
import io.modularmonolith.common.domain.Result;
import io.modularmonolith.common.domain.Uuids;
import java.math.BigDecimal;
import java.math.RoundingMode;
import java.time.Instant;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.UUID;

public final class Order extends Entity {
    private static final DateTimeFormatter DATE_FMT =
            DateTimeFormatter.ofPattern("yyyyMMdd").withZone(ZoneOffset.UTC);

    public record OrderItem(
            UUID id,
            UUID orderId,
            UUID productId,
            String sku,
            String productName,
            int quantity,
            BigDecimal unitPrice,
            BigDecimal lineTotal) {
    }

    private UUID id;
    private String orderNumber;
    private UUID customerId;
    private String customerName;
    private String customerEmail;
    private String shippingStreet;
    private String shippingCity;
    private String shippingCountry;
    private String shippingPostalCode;
    private String currency;
    private BigDecimal totalAmount;
    private OrderStatus status;
    private String carrier;
    private String trackingCode;
    private String rejectionReason;
    private String cancellationReason;
    private String idempotencyKey;
    private Instant fulfilmentStartedAtUtc;
    private Instant createdAtUtc;
    private Instant updatedAtUtc;
    private final List<OrderItem> items = new ArrayList<>();

    private Order() {
    }

    public static Result<Order> create(
            UUID customerId,
            String customerName,
            String recipientName,
            String customerEmail,
            String shippingStreet,
            String shippingCity,
            String shippingCountry,
            String shippingPostalCode,
            String currency,
            List<OrderLineSnapshot> lineSnapshots,
            Instant utcNow) {
        return create(customerId, customerName, recipientName, customerEmail, shippingStreet, shippingCity,
                shippingCountry, shippingPostalCode, currency, lineSnapshots, utcNow, null);
    }

    public static Result<Order> create(
            UUID customerId,
            String customerName,
            String recipientName,
            String customerEmail,
            String shippingStreet,
            String shippingCity,
            String shippingCountry,
            String shippingPostalCode,
            String currency,
            List<OrderLineSnapshot> lineSnapshots,
            Instant utcNow,
            String idempotencyKey) {
        if (lineSnapshots == null || lineSnapshots.isEmpty()) {
            return Result.failure(OrderErrors.EMPTY_ORDER);
        }
        UUID orderId = Uuids.newUuid();
        String shortHex = orderId.toString().replace("-", "").substring(20).toUpperCase(Locale.ROOT);

        Order o = new Order();
        o.id = orderId;
        o.orderNumber = "ORD-" + DATE_FMT.format(utcNow) + "-" + shortHex;
        o.customerId = customerId;
        o.customerName = customerName.trim();
        o.customerEmail = customerEmail.trim().toLowerCase(Locale.ROOT);
        o.shippingStreet = shippingStreet.trim();
        o.shippingCity = shippingCity.trim();
        o.shippingCountry = shippingCountry.trim();
        o.shippingPostalCode = shippingPostalCode.trim();
        o.currency = currency.trim().toUpperCase(Locale.ROOT);
        o.status = OrderStatus.PendingStock;
        o.idempotencyKey = (idempotencyKey == null || idempotencyKey.isBlank()) ? null : idempotencyKey.trim();
        o.createdAtUtc = utcNow;
        o.updatedAtUtc = utcNow;

        BigDecimal sum = BigDecimal.ZERO;
        for (OrderLineSnapshot line : lineSnapshots) {
            BigDecimal lineTotal = line.unitPrice()
                    .multiply(BigDecimal.valueOf(line.quantity()))
                    .setScale(2, RoundingMode.HALF_EVEN);
            o.items.add(new OrderItem(
                    Uuids.newUuid(), orderId, line.productId(), line.sku(), line.productName(),
                    line.quantity(), line.unitPrice(), lineTotal));
            sum = sum.add(lineTotal);
        }
        o.totalAmount = sum.setScale(2, RoundingMode.HALF_EVEN);

        String effectiveRecipient = (recipientName != null && !recipientName.isBlank())
                ? recipientName.strip()
                : o.customerName;

        o.raise(new OrderPlacedDomainEvent(
                o.id, o.orderNumber, o.customerId, o.customerName, effectiveRecipient, o.customerEmail,
                o.shippingStreet, o.shippingCity, o.shippingCountry, o.shippingPostalCode,
                lineSnapshots, utcNow));
        return Result.success(o);
    }

    public static Order rehydrate(
            UUID id,
            String orderNumber,
            UUID customerId,
            String customerName,
            String customerEmail,
            String shippingStreet,
            String shippingCity,
            String shippingCountry,
            String shippingPostalCode,
            String currency,
            BigDecimal totalAmount,
            OrderStatus status,
            String carrier,
            String trackingCode,
            String rejectionReason,
            String cancellationReason,
            String idempotencyKey,
            Instant fulfilmentStartedAtUtc,
            Instant createdAtUtc,
            Instant updatedAtUtc,
            List<OrderItem> existingItems) {
        Order o = new Order();
        o.id = id;
        o.orderNumber = orderNumber;
        o.customerId = customerId;
        o.customerName = customerName;
        o.customerEmail = customerEmail;
        o.shippingStreet = shippingStreet;
        o.shippingCity = shippingCity;
        o.shippingCountry = shippingCountry;
        o.shippingPostalCode = shippingPostalCode;
        o.currency = currency;
        o.totalAmount = totalAmount;
        o.status = status;
        o.carrier = carrier;
        o.trackingCode = trackingCode;
        o.rejectionReason = rejectionReason;
        o.cancellationReason = cancellationReason;
        o.idempotencyKey = idempotencyKey;
        o.fulfilmentStartedAtUtc = fulfilmentStartedAtUtc;
        o.createdAtUtc = createdAtUtc;
        o.updatedAtUtc = updatedAtUtc;
        o.items.addAll(existingItems);
        return o;
    }

    public void confirmStock(Instant utcNow) {
        if (status == OrderStatus.PendingStock) {
            status = OrderStatus.Confirmed;
            updatedAtUtc = utcNow;
        }
    }

    public void rejectNoStock(String reason, Instant utcNow) {
        if (status == OrderStatus.PendingStock) {
            status = OrderStatus.StockRejected;
            rejectionReason = reason;
            updatedAtUtc = utcNow;
        }
    }

    public Result<Void> cancel(String reason, Instant utcNow) {
        if (status != OrderStatus.PendingStock && status != OrderStatus.Confirmed) {
            return Result.failure(OrderErrors.cannotCancelInStatus(status));
        }
        if (fulfilmentStartedAtUtc != null) {
            return Result.failure(OrderErrors.FULFILMENT_STARTED);
        }
        String cleanReason = (reason == null || reason.isBlank()) ? "Customer requested cancellation" : reason.trim();
        status = OrderStatus.Cancelled;
        cancellationReason = cleanReason;
        updatedAtUtc = utcNow;
        raise(new OrderCancelledDomainEvent(id, orderNumber, cleanReason, utcNow));
        return Result.success();
    }

    /** The warehouse started picking: from here on the stock is leaving, so cancelling is refused. */
    public void markFulfilmentStarted(Instant utcNow) {
        // PendingStock is accepted too: a shipment exists only after stock was reserved, so this event can be
        // handled before the order's own order-stock-reserved event.
        if (fulfilmentStartedAtUtc == null
                && (status == OrderStatus.PendingStock || status == OrderStatus.Confirmed)) {
            fulfilmentStartedAtUtc = utcNow;
            updatedAtUtc = utcNow;
        }
    }

    public void markShipped(String newCarrier, String newTrackingCode, Instant utcNow) {
        if (status == OrderStatus.Cancelled || status == OrderStatus.StockRejected) {
            return;
        }
        if (status == OrderStatus.Delivered) {
            // The delivered event was handled first: keep Delivered and take the carrier and tracking code once.
            if (carrier == null) {
                carrier = newCarrier;
                trackingCode = newTrackingCode;
                updatedAtUtc = utcNow;
            }
            return;
        }
        status = OrderStatus.Shipped;
        carrier = newCarrier;
        trackingCode = newTrackingCode;
        updatedAtUtc = utcNow;
    }

    public void markDelivered(Instant utcNow) {
        // PendingStock is accepted too: a delivery can be handled before the order's own order-stock-reserved
        // event, and skipping it would leave the order Shipped for good.
        if (status == OrderStatus.PendingStock || status == OrderStatus.Confirmed || status == OrderStatus.Shipped) {
            status = OrderStatus.Delivered;
            updatedAtUtc = utcNow;
        }
    }

    public UUID id() {
        return id;
    }

    public String orderNumber() {
        return orderNumber;
    }

    public UUID customerId() {
        return customerId;
    }

    public String customerName() {
        return customerName;
    }

    public String customerEmail() {
        return customerEmail;
    }

    public String shippingStreet() {
        return shippingStreet;
    }

    public String shippingCity() {
        return shippingCity;
    }

    public String shippingCountry() {
        return shippingCountry;
    }

    public String shippingPostalCode() {
        return shippingPostalCode;
    }

    public String currency() {
        return currency;
    }

    public BigDecimal totalAmount() {
        return totalAmount;
    }

    public OrderStatus status() {
        return status;
    }

    public String carrier() {
        return carrier;
    }

    public String trackingCode() {
        return trackingCode;
    }

    public String rejectionReason() {
        return rejectionReason;
    }

    public String cancellationReason() {
        return cancellationReason;
    }

    public String idempotencyKey() {
        return idempotencyKey;
    }

    public Instant fulfilmentStartedAtUtc() {
        return fulfilmentStartedAtUtc;
    }

    public Instant createdAtUtc() {
        return createdAtUtc;
    }

    public Instant updatedAtUtc() {
        return updatedAtUtc;
    }

    public List<OrderItem> items() {
        return Collections.unmodifiableList(items);
    }
}
