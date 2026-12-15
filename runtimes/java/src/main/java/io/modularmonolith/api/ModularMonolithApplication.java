package io.modularmonolith.api;

import io.modularmonolith.common.AppEnvironmentConfig;
import io.modularmonolith.common.auth.RequestAuthenticator;
import io.modularmonolith.common.web.AuthAndTraceInterceptor;
import io.modularmonolith.modules.catalog.CatalogModuleConfiguration;
import io.modularmonolith.modules.inventory.InventoryModuleConfiguration;
import io.modularmonolith.modules.orders.OrdersModuleConfiguration;
import io.modularmonolith.modules.shipments.ShipmentsModuleConfiguration;
import io.modularmonolith.modules.users.UsersModuleConfiguration;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Import;
import org.springframework.web.servlet.config.annotation.CorsRegistry;
import org.springframework.web.servlet.config.annotation.InterceptorRegistry;
import org.springframework.web.servlet.config.annotation.WebMvcConfigurer;

@SpringBootApplication(scanBasePackages = {
    "io.modularmonolith.api",
    "io.modularmonolith.common.web",
    "io.modularmonolith.modules.users.features",
    "io.modularmonolith.modules.catalog.features",
    "io.modularmonolith.modules.inventory.features",
    "io.modularmonolith.modules.orders.features",
    "io.modularmonolith.modules.shipments.features"
})
@Import({
    CommonInfrastructureConfiguration.class,
    UsersModuleConfiguration.class,
    CatalogModuleConfiguration.class,
    InventoryModuleConfiguration.class,
    OrdersModuleConfiguration.class,
    ShipmentsModuleConfiguration.class
})
public class ModularMonolithApplication {

    public static void main(String[] args) {
        SpringApplication.run(ModularMonolithApplication.class, args);
    }

    @Bean
    public WebMvcConfigurer appWebMvcConfigurer(
            AppEnvironmentConfig config,
            RequestAuthenticator authenticator) {
        return new WebMvcConfigurer() {
            @Override
            public void addInterceptors(InterceptorRegistry registry) {
                registry.addInterceptor(new AuthAndTraceInterceptor(authenticator));
            }

            @Override
            public void addCorsMappings(CorsRegistry registry) {
                registry.addMapping("/**")
                        .allowedOrigins(config.corsAllowedOrigins().toArray(String[]::new))
                        .allowedMethods("GET", "POST", "PUT", "DELETE", "OPTIONS")
                        .allowedHeaders("*");
            }
        };
    }
}
