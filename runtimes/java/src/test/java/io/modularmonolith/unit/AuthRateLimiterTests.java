package io.modularmonolith.unit;

import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import io.modularmonolith.common.web.AuthRateLimiter;
import java.net.URI;
import java.time.Duration;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RestController;

/** The login and register rate limit holds for every spelling of the path that Spring MVC routes to them. */
class AuthRateLimiterTests {
    @RestController
    static class AuthEndpointsStub {
        @PostMapping("/api/users/login")
        public String login() {
            return "login";
        }

        @PostMapping("/api/users/register")
        public String register() {
            return "register";
        }

        @PostMapping("/api/users/me")
        public String other() {
            return "other";
        }
    }

    private static MockMvc mvc(int permits) {
        return MockMvcBuilders.standaloneSetup(new AuthEndpointsStub())
                .addFilters(new AuthRateLimiter(permits, Duration.ofMinutes(1)))
                .build();
    }

    @Test
    void pathParametersAndPercentEncodingDoNotBypassTheLimit() throws Exception {
        MockMvc mvc = mvc(3);
        // Each spelling reaches the login handler, and each one takes a permit.
        for (String path : List.of("/api/users/login", "/api/users/login;x=1", "/api/users/%6Cogin")) {
            mvc.perform(post(URI.create(path))).andExpect(status().isOk());
        }
        mvc.perform(post(URI.create("/api/users/%6Cogin;x=1")))
                .andExpect(status().isTooManyRequests())
                .andExpect(header().exists("Retry-After"));
        mvc.perform(post(URI.create("/api/users;v=1/login"))).andExpect(status().isTooManyRequests());
        mvc.perform(post(URI.create("/api/users/regist%65r;x=1"))).andExpect(status().isTooManyRequests());

        // Other paths are not limited.
        mvc.perform(post(URI.create("/api/users/me"))).andExpect(status().isOk());
    }

    @Test
    void everyForwardedForHeaderLineIsRead() throws Exception {
        MockMvc mvc = mvc(1);
        // Behind the (loopback) gateway the client is the rightmost untrusted hop across all header lines,
        // so a forged first line does not give the client a fresh bucket.
        mvc.perform(post(URI.create("/api/users/login")).header("X-Forwarded-For", "192.0.2.1", "198.51.100.7"))
                .andExpect(status().isOk());
        mvc.perform(post(URI.create("/api/users/login")).header("X-Forwarded-For", "192.0.2.2", "198.51.100.7"))
                .andExpect(status().isTooManyRequests());
        mvc.perform(post(URI.create("/api/users/login")).header("X-Forwarded-For", "198.51.100.8"))
                .andExpect(status().isOk());
    }
}
