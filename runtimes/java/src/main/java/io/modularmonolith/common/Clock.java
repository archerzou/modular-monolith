package io.modularmonolith.common;

import java.time.Instant;
import java.util.Objects;
import java.util.function.Supplier;

/** The current UTC time. Tests pass a fixed supplier; production uses {@link #system()}. */
public final class Clock {
    private static final Clock SYSTEM = new Clock(Instant::now);

    private final Supplier<Instant> now;

    public Clock(Supplier<Instant> now) {
        this.now = Objects.requireNonNull(now, "now");
    }

    public static Clock system() {
        return SYSTEM;
    }

    public static Clock fixed(Instant instant) {
        return new Clock(() -> instant);
    }

    public Instant utcNow() {
        return now.get();
    }
}
