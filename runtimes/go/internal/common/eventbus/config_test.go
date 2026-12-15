package eventbus_test

import "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"

func configWithTransport(transport string) common.Config {
	return common.Config{EventBusTransport: transport, RabbitMQURL: "amqp://guest:guest@localhost:5672/", RabbitMQExchange: "integration-events"}
}
