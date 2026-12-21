# syntax=docker/dockerfile:1
FROM maven:3.10.2-eclipse-temurin-27 AS build
WORKDIR /src

COPY runtimes/java/pom.xml ./pom.xml
RUN mvn -B dependency:resolve-plugins dependency:resolve -DincludeScope=runtime

COPY runtimes/java/src ./src
RUN mvn -B package -Dmaven.test.skip=true

FROM eclipse-temurin:27-jre-alpine AS runtime
# libsodium computes Argon2id natively (see NativeArgon2id), as it does for the .NET runtime.
RUN apk add --no-cache libsodium && adduser -D -u 10001 modular_monolith
WORKDIR /app

COPY --from=build /src/target/modular-monolith-api-java.jar /app/modular-monolith-api-java.jar

USER modular_monolith
ENV PORT=8080
EXPOSE 8080

# The JVM's default heap limit is a quarter of the container's memory, which leaves most of it unused while the
# collector runs far more often than it has to. This process is the only one in the container.
# An OutOfMemoryError ends the process so the orchestrator restarts it, instead of leaving threads half-dead.
# Native access is enabled for libsodium, which is called through the Foreign Function and Memory API.
ENTRYPOINT ["java", "--enable-native-access=ALL-UNNAMED", "-XX:+UseContainerSupport", "-XX:MaxRAMPercentage=75", "-XX:+ExitOnOutOfMemoryError", "-jar", "/app/modular-monolith-api-java.jar"]
