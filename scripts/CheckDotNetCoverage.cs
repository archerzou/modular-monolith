#:property PublishAot=false
#:property ImplicitUsings=enable
#:property Nullable=enable

using System.Globalization;
using System.Xml.Linq;

if (args.Length == 0 || args[0] is "-h" or "--help")
{
    Console.WriteLine("Usage: dotnet run scripts/CheckDotNetCoverage.cs -- <resultsDir> [--min <percent>]");
    return 0;
}

string resultsDir = args[0];
double minPercent = 95.0;

int minIndex = Array.IndexOf(args, "--min");
if (minIndex >= 0 && minIndex + 1 < args.Length &&
    double.TryParse(args[minIndex + 1], NumberStyles.Float, CultureInfo.InvariantCulture, out double parsed))
{
    minPercent = parsed;
}

if (!Directory.Exists(resultsDir))
{
    await Console.Error.WriteLineAsync($"Coverage results directory not found: {resultsDir}");
    return 1;
}

string[] coberturaFiles = Directory.GetFiles(resultsDir, "coverage.cobertura.xml", SearchOption.AllDirectories);
if (coberturaFiles.Length == 0)
{
    await Console.Error.WriteLineAsync($"No coverage.cobertura.xml files found under: {resultsDir}");
    return 1;
}

// Merge line hits across multiple test runs (e.g. UnitTests + IntegrationTests) by (assembly, file, line).
var assemblyLines = new Dictionary<string, Dictionary<(string File, int Line), bool>>(StringComparer.Ordinal);

foreach (string reportPath in coberturaFiles)
{
    XDocument doc = XDocument.Load(reportPath);
    foreach (XElement pkg in doc.Descendants("package"))
    {
        string pkgName = pkg.Attribute("name")?.Value ?? string.Empty;
        if (!pkgName.StartsWith("ModularMonolith.", StringComparison.Ordinal) ||
            pkgName.Contains("Tests", StringComparison.Ordinal))
        {
            continue;
        }

        if (!assemblyLines.TryGetValue(pkgName, out Dictionary<(string File, int Line), bool>? lineMap))
        {
            lineMap = [];
            assemblyLines[pkgName] = lineMap;
        }

        foreach (XElement cls in pkg.Descendants("class"))
        {
            string filename = (cls.Attribute("filename")?.Value ?? string.Empty).Replace('\\', '/');
            if (filename.Contains("/Migrations/", StringComparison.OrdinalIgnoreCase) ||
                filename.Contains("/obj/", StringComparison.OrdinalIgnoreCase) ||
                filename.Contains("/tests/", StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }

            foreach (XElement line in cls.Element("lines")?.Elements("line") ?? [])
            {
                if (!int.TryParse(line.Attribute("number")?.Value, NumberStyles.Integer, CultureInfo.InvariantCulture, out int lineNumber))
                {
                    continue;
                }

                long hits = long.TryParse(line.Attribute("hits")?.Value, NumberStyles.Integer, CultureInfo.InvariantCulture, out long h) ? h : 0;
                var key = (filename, lineNumber);
                if (lineMap.TryGetValue(key, out bool alreadyCovered))
                {
                    lineMap[key] = alreadyCovered || hits > 0;
                }
                else
                {
                    lineMap[key] = hits > 0;
                }
            }
        }
    }
}

int totalLines = 0;
int coveredLines = 0;

Console.WriteLine();
Console.WriteLine(".NET 11 Merged Line Coverage (Unit + Integration, excluding Migrations)");
Console.WriteLine(new string('=', 76));
Console.WriteLine($"{"Assembly",-46} {"Covered / Total",16} {"Line %",10}");
Console.WriteLine(new string('-', 76));

foreach ((string pkgName, Dictionary<(string File, int Line), bool> lineMap) in assemblyLines.OrderBy(kv => kv.Key, StringComparer.Ordinal))
{
    int pkgTotal = lineMap.Count;
    if (pkgTotal == 0)
    {
        continue;
    }

    int pkgCovered = lineMap.Values.Count(v => v);
    double pkgPct = (double)pkgCovered / pkgTotal * 100.0;
    totalLines += pkgTotal;
    coveredLines += pkgCovered;

    Console.WriteLine($"{pkgName,-46} {$"{pkgCovered} / {pkgTotal}",16} {$"{pkgPct:F2}%",10}");
}

if (totalLines == 0)
{
    await Console.Error.WriteLineAsync("No production ModularMonolith.* line coverage entries found in Cobertura reports.");
    return 1;
}

double totalPercent = (double)coveredLines / totalLines * 100.0;
Console.WriteLine(new string('-', 76));
Console.WriteLine($"{"TOTAL",-46} {$"{coveredLines} / {totalLines}",16} {$"{totalPercent:F2}%",10}");
Console.WriteLine(new string('=', 76));

if (totalPercent + 1e-9 < minPercent)
{
    await Console.Error.WriteLineAsync($"FAIL: .NET 11 line coverage {totalPercent:F2}% is below required {minPercent:F2}%.");
    return 1;
}

Console.WriteLine($"PASS: .NET 11 line coverage {totalPercent:F2}% meets >= {minPercent:F2}% gate.");
return 0;
