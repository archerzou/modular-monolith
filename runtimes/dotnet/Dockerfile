FROM mcr.microsoft.com/dotnet/sdk:11.0 AS build
WORKDIR /src

COPY global.json Directory.Build.props Directory.Packages.props .editorconfig ./

COPY src/Api/ModularMonolith.Api.csproj src/Api/
COPY src/Common/ModularMonolith.Common/ModularMonolith.Common.csproj src/Common/ModularMonolith.Common/

# Restore and publish for the image's own platform, so the app's assemblies can be compiled ahead of time.
RUN dotnet restore src/Api/ModularMonolith.Api.csproj --use-current-runtime -p:PublishReadyToRun=true

COPY src/Common/ src/Common/
COPY src/Api/ src/Api/
ARG RUN_ANALYZERS=true
# ReadyToRun: the application and its packages start from precompiled code instead of going through the JIT
# on every cold start; hot methods are still recompiled with profile data while the process runs.
RUN dotnet publish src/Api/ModularMonolith.Api.csproj -c Release --no-restore --use-current-runtime --self-contained false \
    -p:PublishReadyToRun=true -p:RunAnalyzers=${RUN_ANALYZERS} -o /app/publish

# Chiseled Ubuntu: the ASP.NET Core runtime and its native dependencies only, no shell or package manager,
# and a non-root user by default. The API needs no ICU (InvariantGlobalization) and no time zone data.
FROM mcr.microsoft.com/dotnet/aspnet:11.0-resolute-chiseled AS final
WORKDIR /app
COPY --from=build /app/publish .
USER $APP_UID
EXPOSE 8080
ENTRYPOINT ["dotnet", "ModularMonolith.Api.dll"]
