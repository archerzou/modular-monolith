using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;

namespace ModularMonolith.Common.EventBus;

public static class EventBusServiceCollectionExtensions
{
    /// <summary>
    /// Registers the event bus selected by <c>EventBus:Transport</c>: <c>InMemory</c> (default) or <c>RabbitMq</c>.
    /// Subscriptions are the <see cref="EventBusSubscription"/> singletons modules register.
    /// </summary>
    public static IServiceCollection AddEventBus(this IServiceCollection services, IConfiguration configuration)
    {
        IConfigurationSection section = configuration.GetSection(EventBusOptions.SectionName);
        services.Configure<EventBusOptions>(section);
        EventBusOptions options = section.Get<EventBusOptions>() ?? new EventBusOptions();

        if (!options.UsesRabbitMq &&
            !string.Equals(options.Transport, EventBusTransports.InMemory, StringComparison.OrdinalIgnoreCase))
        {
            throw new InvalidOperationException(
                $"EventBus:Transport must be '{EventBusTransports.InMemory}' or '{EventBusTransports.RabbitMq}', not '{options.Transport}'.");
        }

        services.AddSingleton<EventBusSubscriptions>();
        services.AddSingleton<SubscriptionDispatcher>();
        services.AddSingleton<EventBusDiagnostics>();

        if (options.UsesRabbitMq)
        {
            AddTransport<RabbitMqEventBus>(services);
        }
        else
        {
            AddTransport<InMemoryEventBus>(services);
        }

        return services;
    }

    private static void AddTransport<TEventBus>(IServiceCollection services)
        where TEventBus : class, IEventBus, IHostedService
    {
        services.AddSingleton<TEventBus>();
        services.AddSingleton<IEventBus>(sp => sp.GetRequiredService<TEventBus>());
        services.AddHostedService(sp => sp.GetRequiredService<TEventBus>());
    }
}
