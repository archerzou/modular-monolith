using ModularMonolith.Common.Domain;

namespace ModularMonolith.Modules.Catalog.Domain.Categories;

public sealed class Category : Entity
{
    private Category()
    {
        Slug = string.Empty;
        Name = string.Empty;
        Description = string.Empty;
    }

    public Guid Id { get; private set; }

    public string Slug { get; private set; }

    public string Name { get; private set; }

    public string Description { get; private set; }

    public DateTime CreatedAtUtc { get; private set; }

    public static Result<Category> Create(string slug, string name, string description, DateTime createdAtUtc)
    {
        if (string.IsNullOrWhiteSpace(slug) || string.IsNullOrWhiteSpace(name))
        {
            return Result.Failure<Category>(
                Error.Problem("Catalog.InvalidCategory", "Category slug and name are required."));
        }

        return new Category
        {
            Id = Guid.CreateVersion7(),
            Slug = slug.Trim().ToLowerInvariant(),
            Name = name.Trim(),
            Description = description.Trim(),
            CreatedAtUtc = createdAtUtc
        };
    }
}
