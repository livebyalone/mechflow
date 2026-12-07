// 用途：在 Unity 中严格读取 T27 Boundary DTO，不依赖 .NET 8 或额外解析包。
// 用法：BoundaryParameterDocument.Read(只读流)；2026-12-04；Unity 2022.3 Editor。
// 契约参见 docs/unity-parameters.md；这里只支持这份固定格式，不提供通用 JSON API。
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

namespace Mechflow.UnityBoundaryPreview
{
    internal sealed class BoundaryParameterException : Exception
    {
        internal string Code { get; }
        internal BoundaryParameterException(string code, string message) : base(message) => Code = code;
    }

    internal sealed class BoundaryParameterDocument
    {
        private const int MaxBytes = 4096;
        internal const string TimeUnit = "tick";
        internal int RecruitsPerRound { get; }
        internal int TrainingRoundsPerTick { get; }
        internal string EngineCommit { get; }
        internal string InputDigest { get; }
        // 与 DTO 里的模型指纹不同：锁定本次预览读到的原始参数包字节。
        internal string DocumentDigest { get; }

        private BoundaryParameterDocument(int recruits, int training, string commit, string digest, string documentDigest)
        {
            RecruitsPerRound = recruits;
            TrainingRoundsPerTick = training;
            EngineCommit = commit;
            InputDigest = digest;
            DocumentDigest = documentDigest;
        }

        internal static BoundaryParameterDocument Read(Stream input)
        {
            // 放一个额外字节判断超限；不把任意大小的文件读进内存。
            var bytes = new byte[MaxBytes + 1];
            int length = 0;
            while (length < bytes.Length)
            {
                var count = input.Read(bytes, length, bytes.Length - length);
                if (count == 0) break;
                length += count;
            }
            if (length > MaxBytes) throw new BoundaryParameterException("INPUT_LIMIT", "DTO exceeds 4096 bytes.");
            string text;
            try { text = new UTF8Encoding(false, true).GetString(bytes, 0, length); }
            catch (DecoderFallbackException)
            {
                throw new BoundaryParameterException("INVALID_UTF8", "DTO must be UTF-8.");
            }

            var root = new ObjectReader(text).Read();
            if (Field<int>(root, "formatVersion") != 1)
                throw new BoundaryParameterException("UNSUPPORTED_VERSION", "Expected DTO format version 1.");
            RequireKeys(root, "formatVersion", "profile", "timeUnit", "source", "parameters");
            if (Field<string>(root, "profile") != "mechflow.boundary-training" || Field<string>(root, "timeUnit") != TimeUnit)
                throw Invalid("Expected the Boundary training profile and logical tick unit.");
            var source = Field<Dictionary<string, object>>(root, "source");
            RequireKeys(source, "modelId", "semanticsVersion", "engineCommit", "inputDigest");
            if (Field<string>(source, "modelId") != "boundary.yaml" || Field<int>(source, "semanticsVersion") != 1)
                throw Invalid("Expected the public Boundary model and simulation semantics v1.");
            var commit = Field<string>(source, "engineCommit");
            var digest = Field<string>(source, "inputDigest");
            if (!Regex.IsMatch(commit, @"\A[a-f0-9]{40}\z") || !Regex.IsMatch(digest, @"\Asha256:[a-f0-9]{64}\z"))
                throw Invalid("Invalid source revision or SHA-256 fingerprint.");
            var parameters = Field<Dictionary<string, object>>(root, "parameters");
            RequireKeys(parameters, "recruitsPerRound", "trainingRoundsPerTick");
            var recruits = Field<int>(parameters, "recruitsPerRound");
            var training = Field<int>(parameters, "trainingRoundsPerTick");
            if (recruits < 1 || recruits > 5 || training < 1 || training > 5)
                throw Invalid("Both counts must be integers from 1 to 5.");
            using var sha256 = SHA256.Create();
            var documentDigest = Convert.ToBase64String(sha256.ComputeHash(bytes, 0, length));
            return new BoundaryParameterDocument(recruits, training, commit, digest, documentDigest);
        }

        private static T Field<T>(Dictionary<string, object> value, string key) =>
            value.TryGetValue(key, out var member) && member is T typed ? typed :
                throw Invalid($"Invalid or missing '{key}'.");

        private static void RequireKeys(Dictionary<string, object> value, params string[] keys)
        {
            if (value.Count != keys.Length) throw Invalid("Unexpected or missing DTO member.");
            foreach (var key in keys)
                if (!value.ContainsKey(key)) throw Invalid($"Missing '{key}'.");
        }

        private static BoundaryParameterException Invalid(string message) => new BoundaryParameterException("INVALID_FIELD", message);

        private sealed class ObjectReader
        {
            // Unity 的 JsonUtility 会忽略未知字段；先保留成员名和数字字面量，
            // 连同重复字段、4.0、尾逗号等一起按 T27 契约验证。
            private static readonly Regex Token = new Regex(
                @"\G[ \t\r\n]*(?:""(?<text>(?:[^""\\\x00-\x1f]|\\(?:[""\\/bfnrt]|u[0-9a-fA-F]{4}))*)""|(?<number>-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)|(?<symbol>[{}:\[\],])|(?<literal>true|false|null))",
                RegexOptions.CultureInvariant);
            private static readonly Regex Escape = new Regex(@"\\(?:u([0-9a-fA-F]{4})|([""\\/bfnrt]))", RegexOptions.CultureInvariant);
            private readonly string text;
            private Match token;
            private int offset;

            internal ObjectReader(string text)
            {
                this.text = text;
                token = Token.Match(text);
            }

            internal Dictionary<string, object> Read()
            {
                var result = ReadObject(1);
                // \G 只能匹配当前位置；如果最后还剩非空白，说明有第二个值或杂质。
                for (int i = offset; i < text.Length; i++)
                    if (text[i] != ' ' && text[i] != '\t' && text[i] != '\r' && text[i] != '\n')
                        throw Malformed();
                return result;
            }

            private Dictionary<string, object> ReadObject(int depth)
            {
                Take("{");
                var result = new Dictionary<string, object>(StringComparer.Ordinal);
                if (At("}")) { Advance(); return result; }
                do
                {
                    var key = ReadString();
                    Take(":");
                    if (result.ContainsKey(key)) throw Invalid("Duplicate DTO member.");
                    result.Add(key, ReadValue(depth + 1));
                    if (!At(",")) break;
                    Advance();
                } while (true);
                Take("}");
                return result;
            }

            private object ReadValue(int depth)
            {
                if (depth > 8) throw Malformed();
                if (At("{")) return ReadObject(depth);
                if (At("["))
                {
                    // v1 没有数组；只检查形状，不创建数组或提供动态字段映射。
                    Advance();
                    if (!At("]"))
                    {
                        do
                        {
                            ReadValue(depth + 1);
                            if (!At(",")) break;
                            Advance();
                        } while (true);
                    }
                    Take("]");
                    return null;
                }
                if (token.Groups["text"].Success) return ReadString();
                if (token.Groups["number"].Success)
                {
                    var raw = token.Groups["number"].Value;
                    Advance();
                    return int.TryParse(raw, NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out var number)
                        ? (object)number : null;
                }
                if (token.Groups["literal"].Success) { Advance(); return null; }
                throw Malformed();
            }

            private string ReadString()
            {
                if (!token.Groups["text"].Success) throw Malformed();
                var value = Escape.Replace(token.Groups["text"].Value, DecodeEscape);
                Advance();
                return value;
            }

            private static string DecodeEscape(Match match)
            {
                if (match.Groups[1].Success) return ((char)Convert.ToInt32(match.Groups[1].Value, 16)).ToString();
                return match.Groups[2].Value switch
                {
                    "b" => "\b", "f" => "\f", "n" => "\n", "r" => "\r", "t" => "\t", var literal => literal,
                };
            }

            private bool At(string symbol) => token.Groups["symbol"].Value == symbol;
            private void Take(string symbol)
            {
                if (!At(symbol)) throw Malformed();
                Advance();
            }
            private void Advance()
            {
                offset += token.Length;
                token = Token.Match(text, offset);
            }
            private static BoundaryParameterException Malformed() =>
                new BoundaryParameterException("INVALID_JSON", "Expected one well-formed parameter DTO.");
        }
    }
}
