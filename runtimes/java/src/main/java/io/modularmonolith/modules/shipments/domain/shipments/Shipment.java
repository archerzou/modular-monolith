package io.modularmonolith.modules.shipments.domain.shipments;

import io.modularmonolith.common.domain.Entity;
import io.modularmonolith.common.domain.Result;
import io.modularmonolith.common.domain.Uuids;
import java.time.Instant;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.UUID;

public final class Shipment extends Entity {
    private static final DateTimeFormatter DATE_FMT =
            DateTimeFormatter.ofPattern("yyyyMMdd").withZone(ZoneOffset.UTC);

    public record ShipmentItem(
            UUID id,
            UUID shipmentId,
            UUID productId,
            String sku,
            String productName,
            int quantity) {
    }

    private UUID id;
    private String shipmentNumber;
    private UUID orderId;
    private String orderNumber;
    private String recipientName;
    private String shippingStreet;
    private String shippingCity;
    private String shippingCountry;
    private String shippingPostalCode;
    private ShipmentStatus status;
    private String carrier;
    private String trackingCode;
    private Instant createdAtUtc;
    private Instant updatedAtUtc;
    private Instant dispatchedAtUtc;
    private Instant deliveredAtUtc;
    private final List<ShipmentItem> items = new ArrayList<>();

    private Shipment() {
    }

    public static Shipment create(
            UUID orderId,
            String orderNumber,
            String recipientName,
            String shippingStreet,
            String shippingCity,
            String shippingCountry,
            String shippingPostalCode,
            List<ShipmentItemInput> inputs,
            Instant utcNow) {
        UUID sid = Uuids.newUuid();
        String shortHex = sid.toString().replace("-", "").substring(20).toUpperCase(Locale.ROOT);

        Shipment s = new Shipment();
        s.id = sid;
        s.shipmentNumber = "SHP-" + DATE_FMT.format(utcNow) + "-" + shortHex;
        s.orderId = orderId;
        s.orderNumber = orderNumber;
        s.recipientName = recipientName;
        s.shippingStreet = shippingStreet;
        s.shippingCity = shippingCity;
        s.shippingCountry = shippingCountry;
        s.shippingPostalCode = shippingPostalCode;
        s.status = ShipmentStatus.Pending;
        s.createdAtUtc = utcNow;
        s.updatedAtUtc = utcNow;

        for (ShipmentItemInput in : inputs) {
            s.items.add(new ShipmentItem(
                    Uuids.newUuid(), sid, in.productId(), in.sku(), in.productName(), in.quantity()));
        }
        return s;
    }

    public static Shipment rehydrate(
            UUID id,
            String shipmentNumber,
            UUID orderId,
            String orderNumber,
            String recipientName,
            String shippingStreet,
            String shippingCity,
            String shippingCountry,
            String shippingPostalCode,
            ShipmentStatus status,
            String carrier,
            String trackingCode,
            Instant createdAtUtc,
            Instant updatedAtUtc,
            Instant dispatchedAtUtc,
            Instant deliveredAtUtc,
            List<ShipmentItem> existingItems) {
        Shipment s = new Shipment();
        s.id = id;
        s.shipmentNumber = shipmentNumber;
        s.orderId = orderId;
        s.orderNumber = orderNumber;
        s.recipientName = recipientName;
        s.shippingStreet = shippingStreet;
        s.shippingCity = shippingCity;
        s.shippingCountry = shippingCountry;
        s.shippingPostalCode = shippingPostalCode;
        s.status = status;
        s.carrier = carrier;
        s.trackingCode = trackingCode;
        s.createdAtUtc = createdAtUtc;
        s.updatedAtUtc = updatedAtUtc;
        s.dispatchedAtUtc = dispatchedAtUtc;
        s.deliveredAtUtc = deliveredAtUtc;
        s.items.addAll(existingItems);
        return s;
    }

    public Result<Void> startPicking(Instant utcNow) {
        if (status != ShipmentStatus.Pending) {
            return Result.failure(ShipmentErrors.invalidTransition(status, "start-picking"));
        }
        raiseFulfilmentStarted(utcNow);
        status = ShipmentStatus.Picking;
        updatedAtUtc = utcNow;
        return Result.success();
    }

    public Result<Void> markPacked(Instant utcNow) {
        if (status != ShipmentStatus.Pending && status != ShipmentStatus.Picking) {
            return Result.failure(ShipmentErrors.invalidTransition(status, "mark-packed"));
        }
        raiseFulfilmentStarted(utcNow);
        status = ShipmentStatus.Packed;
        updatedAtUtc = utcNow;
        return Result.success();
    }

    public Result<Void> dispatch(String rawCarrier, String rawTrackingCode, Instant utcNow) {
        if (status != ShipmentStatus.Pending && status != ShipmentStatus.Picking && status != ShipmentStatus.Packed) {
            return Result.failure(ShipmentErrors.invalidTransition(status, "dispatch"));
        }
        String cleanCarrier = (rawCarrier == null || rawCarrier.isBlank()) ? "DHL Express" : rawCarrier.trim();
        String resolvedTracking = (rawTrackingCode == null || rawTrackingCode.isBlank())
                ? "TRK-" + id.toString().replace("-", "").substring(20).toUpperCase(Locale.ROOT)
                : rawTrackingCode.trim().toUpperCase(Locale.ROOT);

        raiseFulfilmentStarted(utcNow);
        status = ShipmentStatus.Dispatched;
        carrier = cleanCarrier;
        trackingCode = resolvedTracking;
        dispatchedAtUtc = utcNow;
        updatedAtUtc = utcNow;
        raise(new ShipmentDispatchedDomainEvent(id, shipmentNumber, orderId, carrier, trackingCode, utcNow));
        return Result.success();
    }

    public Result<Void> confirmDelivery(Instant utcNow) {
        if (status != ShipmentStatus.Dispatched) {
            return Result.failure(ShipmentErrors.invalidTransition(status, "confirm-delivery"));
        }
        status = ShipmentStatus.Delivered;
        deliveredAtUtc = utcNow;
        updatedAtUtc = utcNow;
        raise(new ShipmentDeliveredDomainEvent(id, shipmentNumber, orderId, utcNow));
        return Result.success();
    }

    /** Leaving Pending is the point of no return for the order: Orders stops accepting cancellations. */
    private void raiseFulfilmentStarted(Instant utcNow) {
        if (status == ShipmentStatus.Pending) {
            raise(new ShipmentFulfilmentStartedDomainEvent(id, shipmentNumber, orderId, utcNow));
        }
    }

    public Result<Void> cancelBeforeDispatch(Instant utcNow) {
        if (status == ShipmentStatus.Cancelled) {
            return Result.success();
        }
        if (status == ShipmentStatus.Dispatched || status == ShipmentStatus.Delivered) {
            return Result.failure(ShipmentErrors.invalidTransition(status, "cancel"));
        }
        status = ShipmentStatus.Cancelled;
        updatedAtUtc = utcNow;
        return Result.success();
    }

    public UUID id() {
        return id;
    }

    public String shipmentNumber() {
        return shipmentNumber;
    }

    public UUID orderId() {
        return orderId;
    }

    public String orderNumber() {
        return orderNumber;
    }

    public String recipientName() {
        return recipientName;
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

    public ShipmentStatus status() {
        return status;
    }

    public String carrier() {
        return carrier;
    }

    public String trackingCode() {
        return trackingCode;
    }

    public Instant createdAtUtc() {
        return createdAtUtc;
    }

    public Instant updatedAtUtc() {
        return updatedAtUtc;
    }

    public Instant dispatchedAtUtc() {
        return dispatchedAtUtc;
    }

    public Instant deliveredAtUtc() {
        return deliveredAtUtc;
    }

    public List<ShipmentItem> items() {
        return Collections.unmodifiableList(items);
    }
}
