namespace ModularMonolith.Common;

public sealed record RegisteredModuleSchema(
    string ModuleName,
    string SchemaName,
    Type DbContextType);

public sealed class ModuleSchemaRegistry
{
    private readonly List<RegisteredModuleSchema> _modules = [];

    public ModuleSchemaRegistry(IEnumerable<RegisteredModuleSchema>? descriptors = null)
    {
        if (descriptors is null)
        {
            return;
        }

        foreach (RegisteredModuleSchema descriptor in descriptors)
        {
            Register(descriptor);
        }
    }

    public IReadOnlyCollection<RegisteredModuleSchema> Modules => _modules.AsReadOnly();

    public void Register(RegisteredModuleSchema descriptor)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(descriptor.ModuleName);
        ArgumentException.ThrowIfNullOrWhiteSpace(descriptor.SchemaName);

        if (_modules.Any(m =>
                string.Equals(m.SchemaName, descriptor.SchemaName, StringComparison.OrdinalIgnoreCase) &&
                m.DbContextType != descriptor.DbContextType))
        {
            throw new InvalidOperationException(
                $"PostgreSQL schema '{descriptor.SchemaName}' is already owned by another module DbContext.");
        }

        if (_modules.All(m => m.DbContextType != descriptor.DbContextType))
        {
            _modules.Add(descriptor);
        }
    }
}
