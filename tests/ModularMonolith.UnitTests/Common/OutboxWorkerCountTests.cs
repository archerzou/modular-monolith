using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using ModularMonolith.Common;
using ModularMonolith.Common.Outbox;
using Npgsql;
using Xunit;

namespace ModularMonolith.UnitTests.Common;

public sealed class OutboxWorkerCountTests
{
    private static readonly string[] Schemas = ["users", "catalog", "inventory", "orders", "shipments"];

    [Theory]
    // configured, pool limit, modules -> effective
    [InlineData(4, 64, 5, 4)]
    [InlineData(8, 64, 5, 6)]
    [InlineData(6, 64, 5, 6)]
    [InlineData(4, 10, 5, 1)]
    [InlineData(4, 20, 5, 2)]
    [InlineData(4, 39, 5, 3)]
    [InlineData(4, 100, 5, 4)]
    [InlineData(16, 100, 5, 10)]
    [InlineData(4, 3, 5, 1)]
    [InlineData(1, 64, 5, 1)]
    [InlineData(0, 64, 5, 1)]
    [InlineData(-3, 64, 5, 1)]
    [InlineData(4, 64, 1, 4)]
    [InlineData(4, 64, 0, 4)]
    public void Effective_CapsConfiguredWorkersAtHalfThePoolPerModule(int configured, int poolMax, int moduleCount, int expected) =>
        Assert.Equal(expected, OutboxWorkerCount.Effective(configured, poolMax, moduleCount));

    [Theory]
    [InlineData(4, 64, 4, false)]
    [InlineData(4, 16, 1, true)]
    [InlineData(0, 64, 1, true)]
    public void WorkerCount_ReadsThePoolLimitOfTheDataSource_AndLogsOnlyWhenItChangesTheConfiguredNumber(
        int configured,
        int poolMax,
        int expected,
        bool expectLogged)
    {
        using NpgsqlDataSource dataSource = NpgsqlDataSource.Create($"Host=localhost;Maximum Pool Size={poolMax}");
        RegisteredModuleSchema[] modules = [.. Schemas.Select(schema => new RegisteredModuleSchema(schema, schema, typeof(DbContext)))];
        RecordingLogger logger = new();

        OutboxWorkerCount workerCount = new(dataSource, modules, Options.Create(new OutboxOptions { Workers = configured }), logger);

        Assert.Equal(expected, workerCount.Value);
        Assert.Equal(expectLogged ? 1 : 0, logger.Messages.Count);
        if (expectLogged)
        {
            Assert.Contains($"{expected} worker(s) per module instead of the configured {configured}", logger.Messages[0], StringComparison.Ordinal);
        }
    }

    [Fact]
    public void Workers_DefaultToFour() => Assert.Equal(4, new OutboxOptions().Workers);

    private sealed class RecordingLogger : ILogger<OutboxWorkerCount>
    {
        public List<string> Messages { get; } = [];

        public IDisposable? BeginScope<TState>(TState state)
            where TState : notnull => null;

        public bool IsEnabled(LogLevel logLevel) => true;

        public void Log<TState>(
            LogLevel logLevel,
            EventId eventId,
            TState state,
            Exception? exception,
            Func<TState, Exception?, string> formatter) => Messages.Add(formatter(state, exception));
    }
}
