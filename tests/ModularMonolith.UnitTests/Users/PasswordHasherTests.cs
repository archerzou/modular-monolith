using ModularMonolith.Modules.Users.Features.Authentication;
using Xunit;

namespace ModularMonolith.UnitTests.Users;

public sealed class PasswordHasherTests
{
    private const string CanonicalArgon2idVector =
        "$argon2id$v=19$m=19456,t=2,p=1$AAECAwQFBgcICQoLDA0ODw$hFDIdEJ2XZhoZoy4PXLzYUEuMaEMBvk96XyNVwczjpY";

    [Fact]
    public void NativeAndManagedArgon2id_ProduceTheSameHash()
    {
        byte[] salt = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];

        byte[] native = PasswordHasher.DeriveArgon2idNative("Demo!Admin123", salt, 19_456, 2, 32);
        byte[] managed = PasswordHasher.DeriveArgon2idWithBouncyCastle("Demo!Admin123", salt, 19_456, 2, 32);

        Assert.Equal(managed, native);
    }

    [Fact]
    public void Verify_AcceptsTheCanonicalVectorAndRoundTripsNewHashes()
    {
        Assert.True(PasswordHasher.Verify("Demo!Admin123", CanonicalArgon2idVector));
        Assert.False(PasswordHasher.Verify("Wrong!Password", CanonicalArgon2idVector));

        string hash = PasswordHasher.Hash("Bench!Password123");
        Assert.StartsWith("$argon2id$v=19$m=19456,t=2,p=1$", hash, StringComparison.Ordinal);
        Assert.True(PasswordHasher.Verify("Bench!Password123", hash));
        Assert.False(PasswordHasher.Verify("Bench!Password124", hash));
    }

    [Fact]
    public void Verify_FallsBackToTheManagedPathForOtherSaltSizes()
    {
        byte[] salt = [9, 8, 7, 6, 5, 4, 3, 2];
        byte[] expected = PasswordHasher.DeriveArgon2idWithBouncyCastle("Demo!Admin123", salt, 8_192, 1, 32);
        string phc = $"$argon2id$v=19$m=8192,t=1,p=1${Convert.ToBase64String(salt).TrimEnd('=')}${Convert.ToBase64String(expected).TrimEnd('=')}";

        Assert.True(PasswordHasher.Verify("Demo!Admin123", phc));
    }
}
