using Dapper;
using ModularMonolith.Common.Domain;
using Npgsql;

namespace ModularMonolith.Common.Database;

/// <summary>
/// One pooled Npgsql connection, and at most one transaction, per DI scope (an HTTP request, an outbox batch or an
/// integration event delivery). Write handlers run their hand-written SQL through it, so everything a use case
/// writes, including its outbox rows, commits or rolls back together, as with pgx, sqlx and JdbcTemplate in the
/// other runtimes. Nested <see cref="InTransactionAsync(Func{Task{Result}}, CancellationToken)"/> calls join the
/// outer transaction.
/// </summary>
public sealed class DbSession(NpgsqlDataSource dataSource) : IAsyncDisposable, IDisposable
{
    private NpgsqlConnection? _connection;
    private NpgsqlTransaction? _transaction;
    private List<Action>? _afterCommit;

    public NpgsqlTransaction? Transaction => _transaction;

    public async ValueTask<NpgsqlConnection> GetConnectionAsync(CancellationToken cancellationToken)
    {
        _connection ??= await dataSource.OpenConnectionAsync(cancellationToken);
        return _connection;
    }

    /// <summary>
    /// Hands the connection back to the pool; the next statement takes one again. Call it before work that needs
    /// no database and takes long (hashing a password), so a pooled connection is not held idle meanwhile.
    /// </summary>
    public async ValueTask ReleaseConnectionAsync()
    {
        if (_transaction is not null)
        {
            throw new InvalidOperationException("The connection cannot be released inside a transaction.");
        }

        if (_connection is not null)
        {
            await _connection.DisposeAsync();
            _connection = null;
        }
    }

    /// <summary>Runs <paramref name="work"/> in a transaction that commits only when it returns a success.</summary>
    public Task<Result> InTransactionAsync(Func<Task<Result>> work, CancellationToken cancellationToken) =>
        RunInTransactionAsync(work, result => result.IsSuccess, cancellationToken);

    /// <inheritdoc cref="InTransactionAsync(Func{Task{Result}}, CancellationToken)"/>
    public Task<Result<T>> InTransactionAsync<T>(Func<Task<Result<T>>> work, CancellationToken cancellationToken)
        where T : notnull =>
        RunInTransactionAsync(work, result => result.IsSuccess, cancellationToken);

    /// <summary>Runs <paramref name="work"/> in a transaction that commits unless it throws.</summary>
    public async Task InTransactionAsync(Func<Task> work, CancellationToken cancellationToken) =>
        await RunInTransactionAsync(
            async () =>
            {
                await work();
                return true;
            },
            _ => true,
            cancellationToken);

    /// <summary>Runs <paramref name="action"/> once the current transaction commits, or now when there is none.</summary>
    public void AfterCommit(Action action)
    {
        if (_transaction is null)
        {
            action();
            return;
        }

        (_afterCommit ??= []).Add(action);
    }

    public async Task<int> ExecuteAsync(string sql, object? parameters, CancellationToken cancellationToken)
    {
        NpgsqlConnection connection = await GetConnectionAsync(cancellationToken);
        return await connection.ExecuteAsync(Command(sql, parameters, cancellationToken));
    }

    public async Task<T?> ExecuteScalarAsync<T>(string sql, object? parameters, CancellationToken cancellationToken)
    {
        NpgsqlConnection connection = await GetConnectionAsync(cancellationToken);
        return await connection.ExecuteScalarAsync<T>(Command(sql, parameters, cancellationToken));
    }

    public async Task<T?> QuerySingleOrDefaultAsync<T>(string sql, object? parameters, CancellationToken cancellationToken)
    {
        NpgsqlConnection connection = await GetConnectionAsync(cancellationToken);
        return await connection.QuerySingleOrDefaultAsync<T>(Command(sql, parameters, cancellationToken));
    }

    public async Task<List<T>> QueryAsync<T>(string sql, object? parameters, CancellationToken cancellationToken)
    {
        NpgsqlConnection connection = await GetConnectionAsync(cancellationToken);
        return (await connection.QueryAsync<T>(Command(sql, parameters, cancellationToken))).AsList();
    }

    public async ValueTask DisposeAsync()
    {
        if (_transaction is not null)
        {
            await _transaction.DisposeAsync();
            _transaction = null;
        }

        if (_connection is not null)
        {
            await _connection.DisposeAsync();
            _connection = null;
        }
    }

    public void Dispose()
    {
        _transaction?.Dispose();
        _transaction = null;
        _connection?.Dispose();
        _connection = null;
    }

    private CommandDefinition Command(string sql, object? parameters, CancellationToken cancellationToken) =>
        new(sql, parameters, _transaction, cancellationToken: cancellationToken);

    private async Task<T> RunInTransactionAsync<T>(Func<Task<T>> work, Func<T, bool> shouldCommit, CancellationToken cancellationToken)
    {
        if (_transaction is not null)
        {
            return await work();
        }

        NpgsqlConnection connection = await GetConnectionAsync(cancellationToken);
        _transaction = await connection.BeginTransactionAsync(cancellationToken);
        try
        {
            T result = await work();
            if (shouldCommit(result))
            {
                await _transaction.CommitAsync(cancellationToken);
                RunAfterCommit();
            }
            else
            {
                await _transaction.RollbackAsync(cancellationToken);
            }

            return result;
        }
        finally
        {
            _afterCommit?.Clear();
            await _transaction.DisposeAsync();
            _transaction = null;
        }
    }

    private void RunAfterCommit()
    {
        if (_afterCommit is null)
        {
            return;
        }

        foreach (Action action in _afterCommit)
        {
            action();
        }
    }
}
