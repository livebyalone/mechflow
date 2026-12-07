// Purpose: read the T27 preview DTO from stdin, validate it and print the typed values.
// Usage: dotnet UnityParameterCheck.dll < parameters.json (see docs/unity-parameters.md).
// 2026-12-04; .NET 8 SDK/runtime only; this is not a Unity Editor importer.
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

if (args.Length != 0)
{
    Console.Error.WriteLine("Usage: dotnet UnityParameterCheck.dll < parameters.json");
    return 2;
}

try
{
    const int limit = 4096;
    using var input = Console.OpenStandardInput();
    var bytes = new byte[limit + 1];
    // Reaching EOF before the buffer fills is normal for a valid DTO.
    var length = input.ReadAtLeast(bytes, bytes.Length, false);
    if (length > limit)
        throw new DtoError("INPUT_LIMIT", "$", "DTO exceeds 4096 bytes");

    var text = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: true)
        .GetString(bytes, 0, length);
    using var document = JsonDocument.Parse(text, new JsonDocumentOptions { MaxDepth = 8 });
    var root = document.RootElement;
    if (root.ValueKind != JsonValueKind.Object)
        throw InvalidField("$", "expected a JSON object");
    if (!root.TryGetProperty("formatVersion", out var version))
        throw InvalidField("formatVersion", "required field is missing");
    var formatVersion = Integer(version, "formatVersion");
    if (formatVersion != 1)
        throw new DtoError("UNSUPPORTED_VERSION", "formatVersion", "expected parameter DTO v1");

    RequireKeys(root, "", "formatVersion", "profile", "timeUnit", "source", "parameters");
    var profile = Literal(root.GetProperty("profile"), "profile", "mechflow.boundary-training");
    var timeUnit = Literal(root.GetProperty("timeUnit"), "timeUnit", "tick");
    var source = root.GetProperty("source");
    RequireKeys(source, "source", "modelId", "semanticsVersion", "engineCommit", "inputDigest");
    var modelId = Literal(source.GetProperty("modelId"), "source.modelId", "boundary.yaml");
    var semanticsVersion = Integer(source.GetProperty("semanticsVersion"), "source.semanticsVersion");
    if (semanticsVersion != 1)
        throw InvalidField("source.semanticsVersion", "expected simulation semantics v1");
    var engineCommit = Fingerprint(source.GetProperty("engineCommit"), "source.engineCommit", "^[a-f0-9]{40}\\z");
    var inputDigest = Fingerprint(source.GetProperty("inputDigest"), "source.inputDigest", "^sha256:[a-f0-9]{64}\\z");

    var parameters = root.GetProperty("parameters");
    RequireKeys(parameters, "parameters", "recruitsPerRound", "trainingRoundsPerTick");
    var recruitsPerRound = Count(parameters, "recruitsPerRound");
    var trainingRoundsPerTick = Count(parameters, "trainingRoundsPerTick");

    Console.WriteLine(JsonSerializer.Serialize(new
    {
        formatVersion,
        profile,
        timeUnit,
        source = new { modelId, semanticsVersion, engineCommit, inputDigest },
        parameters = new { recruitsPerRound, trainingRoundsPerTick },
    }));
    return 0;
}
catch (DtoError error)
{
    return Refuse(error.Code, error.Path, error.Message);
}
catch (DecoderFallbackException)
{
    return Refuse("INVALID_UTF8", "$", "expected UTF-8 input");
}
catch (Exception error) when (error is JsonException or InvalidOperationException)
{
    return Refuse("INVALID_JSON", "$", "expected one well-formed parameter DTO");
}
catch (IOException)
{
    return Refuse("INPUT_UNAVAILABLE", "$", "could not read the parameter DTO");
}

static int Refuse(string code, string path, string message)
{
    Console.Error.WriteLine(JsonSerializer.Serialize(new { code, path, message }));
    return 1;
}

static DtoError InvalidField(string path, string message) => new("INVALID_FIELD", path, message);
static string Field(string parent, string name) => parent.Length == 0 ? name : $"{parent}.{name}";

static void RequireKeys(JsonElement value, string path, params string[] keys)
{
    var location = path.Length == 0 ? "$" : path;
    if (value.ValueKind != JsonValueKind.Object)
        throw InvalidField(location, "expected a JSON object");
    var seen = new HashSet<string>(StringComparer.Ordinal);
    foreach (var property in value.EnumerateObject())
    {
        if (!keys.Contains(property.Name, StringComparer.Ordinal))
            throw InvalidField(location, "unexpected field");
        if (!seen.Add(property.Name))
            throw InvalidField(Field(path, property.Name), "duplicate field");
    }
    foreach (var key in keys)
        if (!seen.Contains(key))
            throw InvalidField(Field(path, key), "required field is missing");
}

static string Literal(JsonElement value, string path, string expected)
{
    if (value.ValueKind != JsonValueKind.String || value.GetString() != expected)
        throw InvalidField(path, $"expected '{expected}'");
    return expected;
}

static string Fingerprint(JsonElement value, string path, string pattern)
{
    var text = value.ValueKind == JsonValueKind.String ? value.GetString() : null;
    if (text is null || !Regex.IsMatch(text, pattern))
        throw InvalidField(path, "invalid lowercase fingerprint");
    return text;
}

static int Integer(JsonElement value, string path)
{
    if (value.ValueKind != JsonValueKind.Number || !value.TryGetInt32(out var number))
        throw InvalidField(path, "expected an Int32 JSON integer");
    return number;
}

static int Count(JsonElement parameters, string name)
{
    var path = Field("parameters", name);
    var number = Integer(parameters.GetProperty(name), path);
    if (number is < 1 or > 5)
        throw InvalidField(path, "expected a whole number from 1 to 5");
    return number;
}

sealed class DtoError(string code, string path, string message) : Exception(message)
{
    public string Code { get; } = code;
    public string Path { get; } = path;
}
