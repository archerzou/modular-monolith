using ModularMonolith.Common.Domain;

namespace ModularMonolith.Common;

public sealed class AppException : Exception
{
    public AppException(string requestName, Error? error = null, Exception? innerException = null)
        : base("Application exception occurred.", innerException)
    {
        RequestName = requestName;
        Error = error;
    }

    public string RequestName { get; }

    public Error? Error { get; }
}
