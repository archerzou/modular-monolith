package io.modularmonolith.modules.inventory.features;

import tools.jackson.databind.JsonNode;

final class PurchaseOrderPayload {
    private PurchaseOrderPayload() {
    }

    static int quantity(JsonNode value) {
        return value != null && value.isIntegralNumber() && value.canConvertToInt() ? value.intValue() : 0;
    }

    static String text(JsonNode value) {
        return value != null && value.isString() ? value.asString() : "";
    }
}
