package io.modularmonolith.modules.users.domain.users;

import io.modularmonolith.common.domain.DomainError;
import io.modularmonolith.common.domain.Entity;
import io.modularmonolith.common.domain.Result;
import io.modularmonolith.common.domain.Uuids;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.UUID;

public final class User extends Entity {
    private UUID id;
    private String email;
    private String firstName;
    private String lastName;
    private String passwordHash;
    private String identityId;
    private boolean active;
    private Instant createdAtUtc;
    private final List<Role> roles = new ArrayList<>();

    private User() {
    }

    public static Result<User> create(
            String email,
            String firstName,
            String lastName,
            String passwordHash,
            Role initialRole,
            Instant createdAtUtc) {
        if (email == null || email.isBlank()) {
            return Result.failure(DomainError.problem("Users.InvalidEmail", "Email is required."));
        }
        UUID id = Uuids.newUuid();
        User user = new User();
        user.id = id;
        user.email = email.trim().toLowerCase(Locale.ROOT);
        user.firstName = firstName.trim();
        user.lastName = lastName.trim();
        user.passwordHash = passwordHash;
        user.identityId = id.toString();
        user.active = true;
        user.createdAtUtc = createdAtUtc;
        user.roles.add(initialRole);
        user.raise(new UserRegisteredDomainEvent(id, createdAtUtc));
        return Result.success(user);
    }

    public static Result<User> createFromExternalIdentity(
            String identityId,
            String email,
            String firstName,
            String lastName,
            Role initialRole,
            Instant createdAtUtc) {
        if (identityId == null || identityId.isBlank()) {
            return Result.failure(DomainError.problem("Users.InvalidIdentityId", "External identity subject is required."));
        }
        if (email == null || email.isBlank()) {
            return Result.failure(DomainError.problem("Users.InvalidEmail", "Email is required."));
        }
        UUID id = Uuids.newUuid();
        User user = new User();
        user.id = id;
        user.email = email.trim().toLowerCase(Locale.ROOT);
        user.firstName = firstName.trim();
        user.lastName = lastName.trim();
        user.passwordHash = null;
        user.identityId = identityId.trim();
        user.active = true;
        user.createdAtUtc = createdAtUtc;
        user.roles.add(initialRole);
        user.raise(new UserRegisteredDomainEvent(id, createdAtUtc));
        return Result.success(user);
    }

    public static User rehydrate(
            UUID id,
            String email,
            String firstName,
            String lastName,
            String passwordHash,
            String identityId,
            boolean active,
            Instant createdAtUtc,
            Collection<Role> existingRoles) {
        User user = new User();
        user.id = id;
        user.email = email;
        user.firstName = firstName;
        user.lastName = lastName;
        user.passwordHash = passwordHash;
        user.identityId = identityId;
        user.active = active;
        user.createdAtUtc = createdAtUtc;
        user.roles.addAll(existingRoles);
        return user;
    }

    public void linkExternalIdentity(String newIdentityId) {
        if (newIdentityId != null && !newIdentityId.isBlank()) {
            this.identityId = newIdentityId.trim();
        }
    }

    public Result<Void> updateProfile(String newFirstName, String newLastName, Instant occurredAtUtc) {
        String trimmedFirst = newFirstName.trim();
        String trimmedLast = newLastName.trim();
        if (this.firstName.equals(trimmedFirst) && this.lastName.equals(trimmedLast)) {
            return Result.success();
        }
        this.firstName = trimmedFirst;
        this.lastName = trimmedLast;
        raise(new UserProfileUpdatedDomainEvent(this.id, this.email, this.firstName, this.lastName, occurredAtUtc));
        return Result.success();
    }

    public void setSingleRole(Role role) {
        this.roles.clear();
        this.roles.add(role);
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

    public String passwordHash() {
        return passwordHash;
    }

    public String identityId() {
        return identityId;
    }

    public boolean isActive() {
        return active;
    }

    public Instant createdAtUtc() {
        return createdAtUtc;
    }

    public List<Role> roles() {
        return Collections.unmodifiableList(roles);
    }
}
