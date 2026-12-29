// Decodes the old configurator's SerializedConfiguration blobs (the *.config.pb files branding.py unpack writes)
// with its own protobuf-net types, into JSON-ish text with runtime type names: <name>.old.json next to each input.
// Needs the upstream build from ../build.sh. Run: dotnet run -c Release -- <files.config.pb...>  (DOTNET_ROLL_FORWARD=Major
// if only a newer .NET runtime is installed). make_products.py turns the output into products.json.
using System;
using System.Collections;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Text;
using GuitarConfigurator.NetCore.Configuration.Serialization;
using ProtoBuf;

// Dumps old SerializedConfiguration blobs as JSON-ish text, with runtime type names, for each path given.
static void Dump(object o, StringBuilder sb, int depth)
{
    if (o == null) { sb.Append("null"); return; }
    var t = o.GetType();
    if (t.IsPrimitive || o is string || t.IsEnum || o is decimal) { sb.Append(System.Text.Json.JsonSerializer.Serialize(t.IsEnum ? o.ToString() : o)); return; }
    if (o is byte[] b) { sb.Append(b.Length <= 64 ? "[" + string.Join(",", b) + "]" : $"\"<{b.Length} bytes>\""); return; }
    if (o is IEnumerable e) { sb.Append('['); bool first = true; foreach (var x in e) { if (!first) sb.Append(','); first = false; sb.Append('\n').Append(' ', depth * 2 + 2); Dump(x, sb, depth + 1); } sb.Append(']'); return; }
    sb.Append("{\"$type\":\"").Append(t.Name).Append('"');
    foreach (var p in t.GetProperties(BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance).Where(p => p.GetIndexParameters().Length == 0 && (p.GetMethod?.IsPublic == true || p.GetCustomAttribute<ProtoMemberAttribute>() != null)))
    {
        object v; try { v = p.GetValue(o); } catch { continue; }
        sb.Append(",\"").Append(p.Name).Append("\":"); Dump(v, sb, depth + 1);
    }
    foreach (var f in t.GetFields(BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance).Where(f => f.IsPublic || f.GetCustomAttribute<ProtoMemberAttribute>() != null))
    { sb.Append(",\"").Append(f.Name).Append("\":"); Dump(f.GetValue(o), sb, depth + 1); }
    sb.Append('}');
}
int i = 0;
foreach (var path in args)
{
    Console.Error.WriteLine($"[{++i}/{args.Length}] {path}");
    using var s = File.OpenRead(path);
    var cfg = Serializer.Deserialize<SerializedConfiguration>(s);
    var sb = new StringBuilder(); Dump(cfg, sb, 0);
    File.WriteAllText(Path.ChangeExtension(path, ".old.json"), sb.ToString());
}
