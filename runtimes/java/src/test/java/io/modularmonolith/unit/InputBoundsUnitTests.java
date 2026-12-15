package io.modularmonolith.unit;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertInstanceOf;
import static org.junit.jupiter.api.Assertions.assertTrue;

import io.modularmonolith.common.auth.AppAuthContext;
import io.modularmonolith.common.auth.IPermissionService.AuthenticatedUser;
import io.modularmonolith.common.domain.DomainError;
import io.modularmonolith.common.domain.Result;
import io.modularmonolith.common.domain.ValidationDomainError;
import io.modularmonolith.modules.catalog.features.CreateProduct.CreateProductCommand;
import io.modularmonolith.modules.catalog.features.CreateProduct.CreateProductCommandHandler;
import io.modularmonolith.modules.inventory.features.ReserveOrderStock;
import io.modularmonolith.modules.orders.features.PlaceOrder.PlaceOrderCommand;
import io.modularmonolith.modules.orders.features.PlaceOrder.PlaceOrderCommandHandler;
import io.modularmonolith.modules.orders.features.PlaceOrder.PlaceOrderEndpoint;
import io.modularmonolith.modules.orders.features.PlaceOrder.PlaceOrderLineRequest;
import io.modularmonolith.modules.shipments.features.DispatchShipment.DispatchShipmentCommand;
import io.modularmonolith.modules.shipments.features.DispatchShipment.DispatchShipmentCommandHandler;
import io.modularmonolith.modules.users.features.RegisterUser.RegisterUserCommand;
import io.modularmonolith.modules.users.features.RegisterUser.RegisterUserCommandHandler;
import java.math.BigDecimal;
import java.util.Arrays;
import java.util.List;
import java.util.Set;
import java.util.UUID;
import java.util.stream.IntStream;
import org.junit.jupiter.api.Test;
import org.springframework.http.ResponseEntity;
import org.springframework.mock.web.MockHttpServletRequest;

/**
 * Input that would overflow a column is a 400 before any database work: order line count, the stock rejection
 * reason, and lengths that grow when a value is upper- or lower-cased.
 */
class InputBoundsUnitTests {
    private static List<String> errorCodes(Result<?> result) {
        assertTrue(result.isFailure());
        return assertInstanceOf(ValidationDomainError.class, result.error()).errors().stream()
                .map(DomainError::code)
                .toList();
    }

    private static PlaceOrderCommand order(List<PlaceOrderLineRequest> lines) {
        return new PlaceOrderCommand(UUID.randomUUID(), "buyer@example.com", "Ada Lovelace", "1 Main St",
                "London", "UK", "N1 9GU", lines);
    }

    @Test
    void anOrderHasAtMostOneHundredLines() {
        PlaceOrderCommandHandler handler = new PlaceOrderCommandHandler(null, null, null);
        List<PlaceOrderLineRequest> tooMany = IntStream.range(0, PlaceOrderCommandHandler.MAX_LINES + 1)
                .mapToObj(i -> new PlaceOrderLineRequest(UUID.randomUUID(), 1))
                .toList();
        assertEquals(List.of("Items.MaxLength"), errorCodes(handler.handle(order(tooMany))));
    }

    @Test
    void aNullOrderLineIsAValidationError() {
        PlaceOrderCommandHandler handler = new PlaceOrderCommandHandler(null, null, null);
        PlaceOrderEndpoint endpoint = new PlaceOrderEndpoint(handler);
        MockHttpServletRequest request = new MockHttpServletRequest("POST", "/api/orders");
        request.setAttribute(AppAuthContext.ATTR_USER, new AuthenticatedUser(
                UUID.randomUUID(), "id-1", "buyer@example.com", Set.of("Customer"), Set.of("orders:create")));
        List<PlaceOrderEndpoint.OrderLinePayload> nullLine = Arrays.asList((PlaceOrderEndpoint.OrderLinePayload) null);
        ResponseEntity<Object> response = endpoint.place(request, new PlaceOrderEndpoint.PlaceOrderPayload(
                "Ada", "1 Main St", "London", "UK", "N1 9GU", nullLine), null);
        assertEquals(400, response.getStatusCode().value());
    }

    @Test
    void aLongStockRejectionKeepsWholeSentencesAndCountsTheRest() {
        List<String> few = List.of(
                "SKU 'A' requested 2 but only 1 available.", "SKU 'B' requested 3 but only 0 available.");
        assertEquals(String.join(" ", few), ReserveOrderStock.describeShortages(few));

        List<String> many = IntStream.range(0, 100)
                .mapToObj(i -> "SKU 'SKU-" + i + "-ABCDEFGHIJKL' requested 5 but only 1 available.")
                .toList();
        String reason = ReserveOrderStock.describeShortages(many);
        assertTrue(reason.length() <= ReserveOrderStock.MAX_REJECTION_REASON_LENGTH, reason);
        assertTrue(reason.startsWith(many.get(0) + " " + many.get(1)), reason);
        assertTrue(reason.endsWith(" more lines cannot be reserved."), reason);
    }

    @Test
    void lengthsAreCheckedAfterCaseNormalisation() {
        // "ß" upper-cases to "SS" and "İ" lower-cases to two characters.
        CreateProductCommandHandler products = new CreateProductCommandHandler(null, null);
        assertEquals(List.of("Currency.Length"), errorCodes(products.handle(new CreateProductCommand(
                UUID.randomUUID(), "SKU-1", "Name", "", BigDecimal.TEN, "ßus", 100, false))));

        RegisterUserCommandHandler users = new RegisterUserCommandHandler(null, null, null);
        String email = "İ".repeat(200) + "@example.com";
        assertEquals(List.of("Email.MaxLength"), errorCodes(users.handle(
                new RegisterUserCommand(email, "Passw0rd!", "Ada", "Lovelace"))));

        DispatchShipmentCommandHandler shipments = new DispatchShipmentCommandHandler(null, null);
        assertEquals(List.of("TrackingCode.MaxLength"), errorCodes(shipments.handle(
                new DispatchShipmentCommand(UUID.randomUUID(), "DHL", "ß".repeat(41)))));
    }
}
