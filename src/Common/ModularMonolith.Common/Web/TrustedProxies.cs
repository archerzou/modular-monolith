using System.Net;
using IPNetwork = System.Net.IPNetwork;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.HttpOverrides;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;

namespace ModularMonolith.Common.Web;

/// <summary>
/// Resolves the real client address behind the gateway. <c>X-Forwarded-For</c> is read only when the connection
/// comes from a trusted proxy, and entries are taken from the right until the first untrusted one, so a client
/// cannot pick its own address (and rate-limit bucket) by sending the header itself.
/// </summary>
public static class TrustedProxies
{
    public const string SectionName = "ForwardedHeaders";

    /// <summary>Comma-separated IPs or CIDR ranges of the proxies in front of the API. Loopback is always trusted.</summary>
    public const string TrustedProxiesKey = "TrustedProxies";

    public static IServiceCollection AddTrustedProxyForwarding(this IServiceCollection services, IConfiguration configuration)
    {
        IReadOnlyList<IPNetwork> trusted = Parse(configuration[$"{SectionName}:{TrustedProxiesKey}"]);
        services.Configure<ForwardedHeadersOptions>(options =>
        {
            options.ForwardedHeaders = ForwardedHeaders.XForwardedFor;
            options.ForwardLimit = null;
            options.KnownProxies.Clear();
            options.KnownIPNetworks.Clear();
            options.KnownIPNetworks.Add(IPNetwork.Parse("127.0.0.0/8"));
            options.KnownIPNetworks.Add(IPNetwork.Parse("::1/128"));
            foreach (IPNetwork network in trusted)
            {
                options.KnownIPNetworks.Add(network);
            }
        });

        return services;
    }

    public static IReadOnlyList<IPNetwork> Parse(string? value) =>
        (value ?? string.Empty)
            .Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
            .Select(ParseEntry)
            .ToArray();

    private static IPNetwork ParseEntry(string entry)
    {
        if (entry.Contains('/', StringComparison.Ordinal))
        {
            return IPNetwork.Parse(entry);
        }

        IPAddress address = IPAddress.Parse(entry);
        int prefixLength = address.AddressFamily == System.Net.Sockets.AddressFamily.InterNetwork ? 32 : 128;
        return new IPNetwork(address, prefixLength);
    }

    public static IApplicationBuilder UseTrustedProxyForwarding(this IApplicationBuilder app) => app.UseForwardedHeaders();
}
