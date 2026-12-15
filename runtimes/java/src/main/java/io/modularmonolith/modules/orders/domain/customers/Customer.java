package io.modularmonolith.modules.orders.domain.customers;

import io.modularmonolith.common.domain.Entity;
import java.time.Instant;
import java.util.Locale;
import java.util.UUID;

public final class Customer extends Entity {
    private UUID id;
    private String email;
    private String firstName;
    private String lastName;
    private Instant createdAtUtc;

    private Customer() {
    }

    public static Customer create(UUID id, String email, String firstName, String lastName, Instant createdAtUtc) {
        Customer c = new Customer();
        c.id = id;
        c.email = email.trim().toLowerCase(Locale.ROOT);
        c.firstName = firstName != null ? firstName.trim() : "";
        c.lastName = lastName != null ? lastName.trim() : "";
        c.createdAtUtc = createdAtUtc;
        return c;
    }

    public static Customer rehydrate(UUID id, String email, String firstName, String lastName, Instant createdAtUtc) {
        return create(id, email, firstName, lastName, createdAtUtc);
    }

    public void updateName(String newFirstName, String newLastName) {
        this.firstName = newFirstName != null ? newFirstName.trim() : "";
        this.lastName = newLastName != null ? newLastName.trim() : "";
    }

    public String fullName() {
        return (firstName + " " + lastName).trim();
    }

    public UUID id() {
        return id;
    }

    public String email() {
        return email;
    }

    public String firstName() {
        return firstName;
    }

    public String lastName() {
        return lastName;
    }

    public Instant createdAtUtc() {
        return createdAtUtc;
    }
}
