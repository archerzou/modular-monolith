package common_test

import (
	"testing"

	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/outbox"
)

func TestQualifiedTableRejectsUnsafeNames(t *testing.T) {
	if got := common.QualifiedTable("orders", "outbox_messages"); got != "orders.outbox_messages" {
		t.Fatalf("QualifiedTable = %q", got)
	}
	defer func() {
		if recover() == nil {
			t.Fatal("expected a panic for a name that is not a plain identifier")
		}
	}()
	common.QualifiedTable("orders; DROP TABLE x", "outbox_messages")
}

func TestEventBusTransportIsParsedCaseInsensitively(t *testing.T) {
	t.Setenv("ASPNETCORE_ENVIRONMENT", "Development")
	t.Setenv("Authentication__Mode", "LocalJwt")
	t.Setenv("Jwt__SecretKey", "modular-monolith-local-development-jwt-signing-key-do-not-use-in-production-64b!")
	t.Setenv("EventBus__Transport", "rabbitmq")
	cfg, err := common.LoadConfigFromEnv()
	if err != nil || cfg.EventBusTransport != "RabbitMq" {
		t.Fatalf("expected RabbitMq, got %q (err=%v)", cfg.EventBusTransport, err)
	}
	t.Setenv("EventBus__Transport", "Kafka")
	if _, err := common.LoadConfigFromEnv(); err == nil {
		t.Fatal("expected an unknown transport to be rejected")
	}
}

func TestSagaParallelismSettingsDefaultToFourAndAreReadFromTheEnvironment(t *testing.T) {
	t.Setenv("ASPNETCORE_ENVIRONMENT", "Development")
	t.Setenv("Authentication__Mode", "LocalJwt")
	t.Setenv("Jwt__SecretKey", "modular-monolith-local-development-jwt-signing-key-do-not-use-in-production-64b!")
	t.Setenv("Outbox__Workers", "")
	t.Setenv("EventBus__ConsumerConcurrency", "")
	cfg, err := common.LoadConfigFromEnv()
	if err != nil || cfg.OutboxWorkers != 4 || cfg.EventBusConsumerConcurrency != 4 {
		t.Fatalf("expected both defaults to be 4, got %d and %d (err=%v)", cfg.OutboxWorkers, cfg.EventBusConsumerConcurrency, err)
	}
	if got := outbox.OptionsFrom(cfg).Workers; got != 4 {
		t.Fatalf("outbox options carry %d workers, want 4", got)
	}

	t.Setenv("Outbox__Workers", "1")
	t.Setenv("EventBus__ConsumerConcurrency", "8")
	cfg, err = common.LoadConfigFromEnv()
	if err != nil || cfg.OutboxWorkers != 1 || cfg.EventBusConsumerConcurrency != 8 {
		t.Fatalf("expected 1 and 8, got %d and %d (err=%v)", cfg.OutboxWorkers, cfg.EventBusConsumerConcurrency, err)
	}
}
