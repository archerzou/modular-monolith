package io.modularmonolith.integration;

import org.junit.jupiter.api.extension.ConditionEvaluationResult;
import org.junit.jupiter.api.extension.ExecutionCondition;
import org.junit.jupiter.api.extension.ExtensionContext;

public final class DatabaseConfiguredCondition implements ExecutionCondition {
    @Override
    public ConditionEvaluationResult evaluateExecutionCondition(ExtensionContext context) {
        String appUrl = System.getenv("APP_TEST_DATABASE_URL");
        String springUrl = System.getenv("SPRING_DATASOURCE_URL");
        if ((appUrl != null && !appUrl.isBlank()) || (springUrl != null && !springUrl.isBlank())) {
            return ConditionEvaluationResult.enabled("PostgreSQL test database environment variable is set.");
        }
        return ConditionEvaluationResult.disabled(
                "Skipping PostgreSQL integration tests: neither APP_TEST_DATABASE_URL nor SPRING_DATASOURCE_URL is set.");
    }
}
