package io.modularmonolith.common.outbox;

import java.util.concurrent.atomic.AtomicInteger;

public final class OutboxActivityTracker {
    private final AtomicInteger inFlightBatches = new AtomicInteger();

    public boolean isBusy() {
        return inFlightBatches.get() > 0;
    }

    public void enterBatch() {
        inFlightBatches.incrementAndGet();
    }

    public void exitBatch() {
        inFlightBatches.decrementAndGet();
    }
}
