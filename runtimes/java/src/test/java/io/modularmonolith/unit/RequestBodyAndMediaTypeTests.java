package io.modularmonolith.unit;

import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import ch.qos.logback.classic.Level;
import ch.qos.logback.classic.Logger;
import io.modularmonolith.common.domain.Result;
import io.modularmonolith.common.web.ApiResults;
import io.modularmonolith.common.web.GlobalRestExceptionHandler;
import io.modularmonolith.common.web.MissingFieldDefaults;
import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpInputMessage;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;
import tools.jackson.databind.json.JsonMapper;

/** Request bodies are capped at 1 MB, and media-type errors are 415/406 problems instead of 500. */
class RequestBodyAndMediaTypeTests {
    public record EchoBody(String email, int attempts) {
    }

    @RestController
    static class EchoStub {
        @PostMapping("/echo")
        public ResponseEntity<Object> echo(@RequestBody EchoBody body) {
            return ApiResults.ok(Result.success(body));
        }

        @GetMapping("/negotiated")
        public Map<String, String> negotiated() {
            return Map.of("status", "ok");
        }

        @GetMapping("/bug")
        public String bug() {
            throw new IllegalArgumentException("A programming error, not bad input.");
        }
    }

    private static final JsonMapper MAPPER = JsonMapper.builder().build();

    private static MockMvc mvc() {
        return MockMvcBuilders.standaloneSetup(new EchoStub())
                .setControllerAdvice(new GlobalRestExceptionHandler(), new MissingFieldDefaults(MAPPER))
                .build();
    }

    @Test
    void bodiesOverOneMegabyteAreRefusedWith413() throws Exception {
        MockMvc mvc = mvc();
        mvc.perform(post("/echo").contentType(MediaType.APPLICATION_JSON).content("{\"email\":\"a@b.c\"}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.attempts").value(0));

        String padding = "a".repeat(MissingFieldDefaults.MAX_BODY_BYTES);
        mvc.perform(post("/echo").contentType(MediaType.APPLICATION_JSON).content("{\"email\":\"" + padding + "\"}"))
                .andExpect(status().is(413))
                .andExpect(content().contentType(MediaType.APPLICATION_PROBLEM_JSON))
                .andExpect(jsonPath("$.status").value(413));
    }

    @Test
    void aBodyWithoutContentLengthIsReadOnlyUpToTheCap() {
        byte[] oversized = ("{\"email\":\"" + "a".repeat(MissingFieldDefaults.MAX_BODY_BYTES) + "\"}")
                .getBytes(StandardCharsets.UTF_8);
        HttpInputMessage chunked = new HttpInputMessage() {
            @Override
            public InputStream getBody() {
                return new ByteArrayInputStream(oversized);
            }

            @Override
            public HttpHeaders getHeaders() {
                return new HttpHeaders();
            }
        };
        assertThrows(MissingFieldDefaults.RequestBodyTooLargeException.class,
                () -> new MissingFieldDefaults(MAPPER).beforeBodyRead(chunked, null, EchoBody.class, null));
    }

    @Test
    void mediaTypeErrorsAre415And406AndWritesAlwaysAnswerJson() throws Exception {
        MockMvc mvc = mvc();
        mvc.perform(post("/echo").contentType(MediaType.APPLICATION_FORM_URLENCODED).content("email=a%40b.c"))
                .andExpect(status().isUnsupportedMediaType())
                .andExpect(jsonPath("$.status").value(415));
        mvc.perform(get("/negotiated").accept(MediaType.TEXT_PLAIN))
                .andExpect(status().isNotAcceptable());
        mvc.perform(post("/echo").contentType(MediaType.APPLICATION_JSON).accept(MediaType.TEXT_PLAIN)
                        .content("{\"email\":\"a@b.c\"}"))
                .andExpect(status().isOk())
                .andExpect(content().contentType(MediaType.APPLICATION_JSON));
    }

    @Test
    void anIllegalArgumentExceptionIsAServerFaultNotBadInput() throws Exception {
        Logger logger = (Logger) org.slf4j.LoggerFactory.getLogger(GlobalRestExceptionHandler.class);
        Level previous = logger.getLevel();
        logger.setLevel(Level.OFF);
        try {
            mvc().perform(get("/bug")).andExpect(status().isInternalServerError());
        } finally {
            logger.setLevel(previous);
        }
    }
}
