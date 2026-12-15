package io.modularmonolith.common.outbox;

import java.time.Duration;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;

/**
 * Wakes one module's outbox workers. The signal holds at most one pulse and each pulse is taken by exactly
 * one waiting worker, so a commit wakes one idle worker instead of all of them. A pulse sent while every
 * worker is busy stays until the next worker waits.
 */
public final class OutboxWakeupSignal {
    private final LinkedBlockingQueue<Boolean> channel = new LinkedBlockingQueue<>(1);

    public void pulse() {
        channel.offer(Boolean.TRUE);
    }

    public void waitForSignalOrTimeout(Duration fallbackInterval) throws InterruptedException {
        channel.poll(fallbackInterval.toMillis(), TimeUnit.MILLISECONDS);
    }

    public void waitForSignal() throws InterruptedException {
        channel.take();
    }
}
