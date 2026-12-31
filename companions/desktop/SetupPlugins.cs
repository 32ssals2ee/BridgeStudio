using System;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;
using JsonObject = System.Collections.Generic.Dictionary<string, object>;

namespace BridgeRemoval
{
    // Only the installer supplies plugin IDs. The local registry never supplies a path.
    static class SetupPlugins
    {
        const string VersionPattern = @"\A[0-9]{1,9}\.[0-9]{1,9}\.[0-9]{1,9}(?:[.-][0-9A-Za-z.-]+)?\z";
        const int Limit = 2097152;

        // JavaScriptSerializer also accepts unquoted keys and silently replaces duplicate
        // members. Count quoted keys before parsing and compare with the decoded tree.
        static readonly Regex Token = new Regex(
            @"\G(?:[ \t\r\n]+|[{}\[\],]|true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?(?=[ \t\r\n,}\]]|\z)" +
            @"|""(?>[^""\\\x00-\x1f]+|\\(?:[""\\/bfnrt]|u[0-9a-fA-F]{4}))*""(?:[ \t\r\n]*:)?)");

        static int Members(object value)
        {
            var obj = value as JsonObject;
            if (obj != null) return obj.Count + obj.Values.Sum(item => Members(item));
            var array = value as object[];
            return array == null ? 0 : array.Sum(item => Members(item));
        }

        static JsonObject Decode(FileStream input)
        {
            if (input.Length > Limit) return null;
            string text;
            using (var reader = new StreamReader(input, new UTF8Encoding(false, true), false, 4096, true))
                text = reader.ReadToEnd();
            if (text.StartsWith("\uFEFF", StringComparison.Ordinal)) text = text.Substring(1);
            int pos = 0;
            int keys = 0;
            while (pos < text.Length)
            {
                var match = Token.Match(text, pos);
                if (!match.Success) return null;
                pos += match.Length;
                if (text[pos - 1] == ':') ++keys;
            }
            var parser = new JavaScriptSerializer { MaxJsonLength = Limit, RecursionLimit = 64 };
            var data = parser.DeserializeObject(text) as JsonObject;
            return data != null && Members(data) == keys ? data : null;
        }

        static JsonObject Read(FileStream input)
        {
            JsonObject data;
            try { data = Decode(input); }
            catch (ArgumentException ex) { throw new InvalidDataException("扩展状态编码或格式错误。", ex); }
            catch (InvalidOperationException ex) { throw new InvalidDataException("扩展状态格式错误。", ex); }
            if (data == null) throw new InvalidDataException();
            return data;
        }

        static string Field(JsonObject row, string name)
        {
            object value;
            row.TryGetValue(name, out value);
            return value as string ?? "";
        }

        static bool ValidRecord(string id, JsonObject row, bool removed)
        {
            if (row == null || !Regex.IsMatch(id, @"\A[a-z0-9][a-z0-9_-]{0,40}\z")) return false;
            object value;
            if (row.TryGetValue("data_version", out value) &&
                (!(value is int) || (int)value < 1 || (int)value > 65535)) return false;
            if (removed)
            {
                string archive = Field(row, "archive");
                if (!archive.StartsWith(id, StringComparison.Ordinal)
                    || !Regex.IsMatch(archive.Substring(id.Length), @"\A-[0-9]{8}-[0-9]{6}(?:-[0-9]+)?\z"))
                    return false;
                if (!row.TryGetValue("restorable", out value) || false.Equals(value)) return true;
                return true.Equals(value) && Regex.IsMatch(Field(row, "version"), VersionPattern)
                    && Regex.IsMatch(Field(row, "tree_sha256"), @"\A[a-f0-9]{64}\z");
            }
            if (!Regex.IsMatch(Field(row, "version"), VersionPattern) || !row.TryGetValue("previous", out value)
                || !(value is object[])) return false;
            foreach (object item in (object[])value)
            {
                var prior = item as JsonObject;
                if (prior == null || !Regex.IsMatch(Field(prior, "version"), VersionPattern)
                    || Field(prior, "backup").Length == 0) return false;
            }
            return true;
        }

        static bool SameRoot(JsonObject config, string root)
        {
            object value;
            if (!config.TryGetValue("data_dir", out value) || value == null) return true;
            if (!(value is string)) return false;
            string path = ((string)value).Trim().Replace('/', '\\');
            if (path.Length == 0) return true;
            path = path.TrimEnd('\\');
            return path == "." || String.Equals(path, root, StringComparison.OrdinalIgnoreCase);
        }

        internal static string[] Removed(RemovalFiles fs, ref string warning)
        {
            try
            {
                // Pin the host's existing writer lock and snapshot until activation completes.
                string id;
                fs.Read(Path.Combine(fs.Root, @".state\plugin_registry.lock"), false, true, out id);
                var state = fs.Read(Path.Combine(fs.Root, @".state\plugin_registry.json"), false, true, out id);
                if (state == null) return new string[0];
                var data = Read(state);
                object value;
                if (!data.TryGetValue("packages", out value) || !(value is JsonObject))
                    throw new InvalidDataException();
                var packages = (JsonObject)value;
                if (!data.TryGetValue("removed", out value)) return new string[0];
                var removed = value as JsonObject;
                if (removed == null || packages.Any(p => !ValidRecord(p.Key, p.Value as JsonObject, false))
                    || removed.Any(p => packages.ContainsKey(p.Key) || !ValidRecord(p.Key, p.Value as JsonObject, true)))
                    throw new InvalidDataException();
                var prefixes = SetupIdentity.Optional.Where(removed.ContainsKey).Select(p => "plugins/" + p + "/").ToArray();
                if (prefixes.Length == 0) return prefixes;
                var file = fs.Read(Path.Combine(fs.Root, "config.json"), false, true, out id);
                if (file == null) return prefixes;
                return SameRoot(Read(file), fs.Root) ? prefixes : new string[0];
            }
            catch (InvalidDataException)
            {
                warning += "无法核实本目录的扩展卸载记录，已按完整发行包修复。请在插件中心核对扩展状态。\r\n";
                return new string[0];
            }
        }
    }
}
