using System.Net;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.HttpOverrides;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using ModularMonolith.Common.Web;
using Xunit;

namespace ModularMonolith.UnitTests.Common;

public sealed class TrustedProxiesTests
{
    [Fact]
    public void Parse_AcceptsAddressesAndRanges()
    {
        IReadOnlyList<System.Net.IPNetwork> networks = TrustedProxies.Parse(" 10.0.0.0/8, 192.168.1.10 ,fd00::/8,, ::2 ");

        Assert.Equal(4, networks.Count);
        Assert.True(networks[0].Contains(IPAddress.Parse("10.20.30.40")));
        Assert.Equal(32, networks[1].PrefixLength);
        Assert.True(networks[2].Contains(IPAddress.Parse("fd12::1")));
        Assert.Equal(128, networks[3].PrefixLength);
        Assert.Empty(TrustedProxies.Parse(null));
    }

    [Theory]
    [InlineData("172.18.0.5", "198.51.100.7, 203.0.113.9, 172.18.0.3", "203.0.113.9")]
    [InlineData("127.0.0.1", "203.0.113.9", "203.0.113.9")]
    [InlineData("198.51.100.1", "203.0.113.9", "198.51.100.1")]
    [InlineData("172.18.0.5", "", "172.18.0.5")]
    public async Task ClientAddress_IsTheRightmostUntrustedHop(string peer, string forwardedFor, string expected)
    {
        IConfiguration configuration = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?> { ["ForwardedHeaders:TrustedProxies"] = "172.16.0.0/12" })
            .Build();
        ServiceProvider services = new ServiceCollection().AddTrustedProxyForwarding(configuration).BuildServiceProvider();
        IPAddress? seen = null;
        ForwardedHeadersMiddleware middleware = new(
            context =>
            {
                seen = context.Connection.RemoteIpAddress;
                return Task.CompletedTask;
            },
            NullLoggerFactory.Instance,
            services.GetRequiredService<IOptions<ForwardedHeadersOptions>>());

        DefaultHttpContext context = new();
        context.Connection.RemoteIpAddress = IPAddress.Parse(peer);
        if (forwardedFor.Length > 0)
        {
            context.Request.Headers["X-Forwarded-For"] = forwardedFor;
        }

        await middleware.Invoke(context);

        Assert.Equal(IPAddress.Parse(expected), seen);
    }
}
