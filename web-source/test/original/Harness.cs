// Runs the original KFDtool code and prints what it makes, for comparison with the
// browser version. All keys are random numbers from a fixed seed.
using System;
using System.Collections.Generic;
using System.Collections.ObjectModel;
using System.IO;
using System.Linq;
using System.Text;
using KFDtool.Adapter.Device;
using KFDtool.Container;
using KFDtool.P25.Kmm;
using KFDtool.P25.Partition;
using KFDtool.P25.ThreeWire;
using KFDtool.P25.TransferConstructs;
using KFDtool.P25.Validator;
using KFDtool.Shared;

static class Harness
{
    static readonly Random Rng = new Random(20261230);
    static string Hex(IEnumerable<byte> b) { return BitConverter.ToString(b.ToArray()).Replace("-", ""); }
    static byte[] Bytes(int n) { var b = new byte[n]; Rng.NextBytes(b); return b; }
    static readonly int[] Algs = { 0x84, 0x81, 0x9F, 0xAA };
    static int LengthOf(int alg) { return alg == 0x84 ? 32 : alg == 0xAA ? 5 : 8; }
    static string Json(params object[] pairs)
    {
        var parts = new List<string>();
        for (int i = 0; i < pairs.Length; i += 2)
        {
            object v = pairs[i + 1];
            string s = v is string ? ((string)v).StartsWith("[") ? (string)v : "\"" + ((string)v).Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"" : v is bool ? ((bool)v ? "true" : "false") : v.ToString();
            parts.Add("\"" + pairs[i] + "\":" + s);
        }
        return "{" + string.Join(",", parts) + "}";
    }
    static void Print(params object[] pairs) { Console.WriteLine(Json(pairs)); }
    static string Frame(KmmBody body) { return Hex(new KmmFrame(body).ToBytes()); }

    static CmdKeyItem RandomKey(int alg)
    {
        return new CmdKeyItem(Rng.Next(2) == 0, Rng.Next(1, 5), Rng.Next(65536), Rng.Next(4) == 0, Rng.Next(65536), alg, Bytes(LengthOf(alg)).ToList());
    }
    static string Json(CmdKeyItem k)
    {
        return Json("useActiveKeyset", k.UseActiveKeyset, "keysetId", k.KeysetId, "sln", k.Sln, "isKek", k.IsKek, "keyId", k.KeyId, "algorithmId", k.AlgorithmId, "key", Hex(k.Key));
    }

    static void Vectors()
    {
        Print("t", "kmm", "f", "keysetIds", "out", Frame(new InventoryCommandListActiveKsetIds()));
        Print("t", "kmm", "f", "keysets", "out", Frame(new InventoryCommandListKeysetTaggingInfo()));
        Print("t", "kmm", "f", "kmfRsi", "out", Frame(new InventoryCommandListKmfRsi()));
        Print("t", "kmm", "f", "mnp", "out", Frame(new InventoryCommandListMnp()));
        Print("t", "kmm", "f", "rsis", "out", Frame(new InventoryCommandListRsiItems()));
        Print("t", "kmm", "f", "zeroize", "out", Frame(new ZeroizeCommand()));
        for (int i = 0; i < 200; i++)
        {
            int a = Rng.Next(0x1000000), b = Rng.Next(0x1000000), c = Rng.Next(0x10000), d = Rng.Next(1, 256), e = Rng.Next(1, 256);
            Print("t", "kmm", "f", "keys", "a", a, "b", c, "out", Frame(new InventoryCommandListActiveKeys { InventoryMarker = a, MaxKeysRequested = c }));
            Print("t", "kmm", "f", "loadConfig", "a", a, "b", c, "out", Frame(new LoadConfigCommand { KmfRsi = a, MessageNumberPeriod = c }));
            Print("t", "kmm", "f", "changeRsi", "a", a, "b", b, "c", c, "out", Frame(new ChangeRsiCommand { RsiOld = a, RsiNew = b, MessageNumber = c }));
            Print("t", "kmm", "f", "changeover", "a", d, "b", e, "out", Frame(new ChangeoverCommand { KeysetIdSuperseded = d, KeysetIdActivated = e }));
        }
        for (int i = 0; i < 400; i++)
        {
            int alg = Algs[Rng.Next(4)];
            bool wrap = alg != 0xAA && Rng.Next(2) == 0;
            int count = Rng.Next(1, 14);
            var cmd = new ModifyKeyCommand { KeysetId = Rng.Next(256), AlgorithmId = alg };
            var items = new List<string>();
            CmdKeyItem kek = null;
            if (wrap) { kek = RandomKey(0x84); cmd.Kek = kek; }
            for (int j = 0; j < count; j++)
            {
                var k = RandomKey(alg); bool erase = Rng.Next(5) == 0;
                items.Add(Json("sln", k.Sln, "keyId", k.KeyId, "isKek", k.IsKek, "erase", erase, "key", Hex(k.Key)));
                cmd.KeyItems.Add(new KeyItem2(k, erase).Item);
            }
            Print("t", "modify", "keysetId", cmd.KeysetId, "algorithmId", alg, "kek", kek == null ? "" : Json(kek).Insert(0, "[") + "]", "keys", "[" + string.Join(",", items) + "]", "out", Frame(cmd));
        }
        for (int i = 0; i < 200; i++)
        {
            var keys = Enumerable.Range(0, Rng.Next(1, 60)).Select(_ => RandomKey(Algs[Rng.Next(4)])).ToList();
            int max = Rng.Next(2) == 0 ? 512 : 250;
            var groups = KeyPartitioner.PartitionKeys(keys, max);
            Print("t", "partition", "max", max, "keys", "[" + string.Join(",", keys.Select(k => Json(k))) + "]",
                "out", "[" + string.Join(",", groups.Select(g => "[" + string.Join(",", g.Select(k => keys.IndexOf(k))) + "]")) + "]");
        }
        // every key in the validator's own lists, then random ones
        var special = File.ReadAllLines("special-keys.txt").Where(l => l.Length > 0).Select(l => Utility.ByteStringToByteList(l)).ToList();
        for (int i = 0; i < 4000; i++)
        {
            int alg = Rng.Next(12) == 0 ? Rng.Next(256) : Algs[Rng.Next(4)];
            List<byte> key;
            if (i < special.Count) { key = special[i]; alg = key.Count == 32 ? 0x84 : key.Count == 5 ? 0xAA : 0x81; }
            else
            {
                key = Bytes(Rng.Next(20) == 0 ? Rng.Next(1, 40) : LengthOf(alg)).ToList();
                if (key.Count == 8 && Rng.Next(3) > 0) key = KFDtool.P25.Generator.KeyGenerator.FixupKeyParity(key.ToArray()).ToList();
            }
            int[] slns = { 0, 1, 4095, 4096, 61439, 61440, 65535, 65536, -1, Rng.Next(65536) };
            int ks = Rng.Next(15) == 0 ? Rng.Next(-1, 258) : 1, sln = i < special.Count ? 1 : slns[Rng.Next(slns.Length)], kid = Rng.Next(15) == 0 ? 65536 : Rng.Next(65536);
            bool kek = i >= special.Count && Rng.Next(2) == 0;
            var r = FieldValidator.KeyloadValidate(ks, sln, kek, kid, alg, key);
            Print("t", "validate", "keysetId", ks, "sln", sln, "isKek", kek, "keyId", kid, "algorithmId", alg, "key", Hex(key), "out", r.Item1.ToString(), "msg", r.Item2);
        }
        for (int i = 0; i < 300; i++)
        {
            var key = Bytes(8);
            Print("t", "parity", "key", Hex(key), "out", Hex(KFDtool.P25.Generator.KeyGenerator.FixupKeyParity(key)));
        }
    }

    class KeyItem2
    {
        public KFDtool.P25.Kmm.KeyItem Item;
        public KeyItem2(CmdKeyItem k, bool erase)
        {
            Item = new KFDtool.P25.Kmm.KeyItem { SLN = k.Sln, KeyId = k.KeyId, Key = k.Key.ToArray(), KEK = k.IsKek, Erase = erase };
        }
    }

    static readonly TwiKfdDevice Kind = Environment.GetEnvironmentVariable("KFD_ADAPTER") == "kfd100" ? TwiKfdDevice.KfdTool : TwiKfdDevice.KfdShield;

    static BaseDevice Device(string port)
    {
        return new BaseDevice
        {
            DeviceType = BaseDevice.DeviceTypeOptions.TwiKfdDevice,
            KfdDeviceType = Kind,
            TwiKfdtoolDevice = new TwiKfdtoolDevice { ComPort = "COM" + port },
        };
    }

    // KEY = active,keyset,sln,kek,keyid,alg,hex
    static CmdKeyItem ParseKey(string s)
    {
        var p = s.Split(',');
        return new CmdKeyItem(p[0] == "1", int.Parse(p[1]), int.Parse(p[2]), p[3] == "1", int.Parse(p[4]), int.Parse(p[5]), Utility.ByteStringToByteList(p[6]));
    }

    static string Run(string op, string[] a, BaseDevice d)
    {
        switch (op)
        {
            case "load": Interact.Keyload(d, a.Select(ParseKey).ToList()); return "ok";
            case "loadkek": Interact.Keyload(d, a.Skip(1).Select(ParseKey).ToList(), ParseKey(a[0])); return "ok";
            case "erase": Interact.EraseKey(d, a.Select(ParseKey).ToList()); return "ok";
            case "eraseall": Interact.EraseAllKeys(d); return "ok";
            case "keys": return string.Join(";", Interact.ViewKeyInfo(d).OrderBy(k => k.KeysetId).ThenBy(k => k.Sln).Select(k => k.KeysetId + "," + k.Sln + "," + k.AlgorithmId + "," + k.KeyId));
            case "rsis": return string.Join(";", Interact.ViewRsiItems(d).OrderBy(r => r.RSI).Select(r => r.RSI + "," + r.MN));
            case "kmf": return Interact.ViewKmfRsi(d).ToString();
            case "mnp": return Interact.ViewMnp(d).ToString();
            case "config": { var r = Interact.LoadConfig(d, int.Parse(a[0]), int.Parse(a[1])); return r.RSI + "," + r.MN + "," + r.Status; }
            case "rsi": return Interact.ChangeRsi(d, int.Parse(a[0]), int.Parse(a[1]), int.Parse(a[2])).Status.ToString();
            case "keysets": return string.Join(";", Interact.ViewKeysetTaggingInfo(d).OrderBy(k => k.KeysetId).Select(k => k.KeysetId + "," + k.KeysetType + "," + k.KeysetName));
            case "changeover": { var r = Interact.ActivateKeyset(d, int.Parse(a[0]), int.Parse(a[1])); return r.KeysetIdSuperseded + "," + r.KeysetIdActivated; }
            case "detect": Interact.CheckTargetMrConnection(d); return "ok";
            case "selftest": return Interact.SelfTest(d);
            case "info": return string.Join(",", Interact.ReadAdapterProtocolVersion(d), Interact.ReadFirmwareVersion(d), Interact.ReadUniqueId(d), Interact.ReadModel(d), Interact.ReadHardwareRevision(d), Interact.ReadSerialNumber(d));
        }
        throw new ArgumentException(op);
    }

    // Reads "op arg arg" lines; answers each with one line.
    static void Session(string port)
    {
        string line;
        while ((line = Console.ReadLine()) != null)
        {
            var p = line.Split(' ');
            try { Console.WriteLine("= " + Run(p[0], p.Skip(1).ToArray(), Device(port))); }
            catch (Exception ex) { Console.WriteLine("! " + ex.Message.Replace("\r", "").Replace("\n", " | ")); }
        }
    }

    // Emulates a radio with the original code, and prints the keys that arrive.
    static void Emulate(string port)
    {
        var ap = new KFDtool.Adapter.Protocol.Adapter.AdapterProtocol("COM" + port, Kind);
        ap.Open(); ap.Clear();
        var twp = new ThreeWireProtocol(ap);
        Console.WriteLine("ready");
        new System.Threading.Thread(() => { Console.ReadLine(); ap.Cancel(); }) { IsBackground = true }.Start();
        twp.MrRunProducer();
        Console.WriteLine((twp.Status ?? "").Replace(Environment.NewLine, "|"));
    }

    static void WriteContainer(string path, string password)
    {
        var inner = ContainerUtilities.CreateInnerContainer();
        string[] names = { "Key <1> & \"co\"", "Zoë 日本", " spaced  name " };
        for (int i = 0; i < 3; i++)
        {
            int alg = Algs[i];
            inner.Keys.Add(new KFDtool.Container.KeyItem { Id = i + 1, Name = names[i], ActiveKeyset = i == 0, KeysetId = i + 1, Sln = i == 2 ? 61440 : i + 1, KeyTypeAuto = i == 0, KeyTypeTek = i == 1, KeyTypeKek = i == 2, KeyId = 100 + i, AlgorithmId = alg, Key = Hex(Bytes(LengthOf(alg))) });
        }
        inner.NextKeyNumber = 4;
        inner.Groups.Add(new GroupItem { Id = 1, Name = "Group 1", Keys = new List<int> { 3, 1 } });
        inner.Groups.Add(new GroupItem { Id = 2, Name = "Empty", Keys = new List<int>() });
        inner.NextGroupNumber = 3;
        var outer = ContainerUtilities.CreateOuterContainer(password);
        File.WriteAllBytes(path, ContainerUtilities.EncryptOuterContainer(outer.Container, inner, outer.Key));
        Console.WriteLine(ContainerUtilities.SerializeInnerContainer(inner).DocumentElement.OuterXml);
    }

    static void ReadContainer(string path, string password)
    {
        var r = ContainerUtilities.DecryptOuterContainer(File.ReadAllBytes(path), password);
        Console.WriteLine(ContainerUtilities.SerializeInnerContainer(r.ContainerInner).DocumentElement.OuterXml);
    }

    static void Main(string[] a)
    {
        Console.OutputEncoding = new UTF8Encoding(false);
        switch (a[0])
        {
            case "vectors": Vectors(); break;
            case "session": Session(a[1]); break;
            case "emulate": Emulate(a[1]); break;
            case "write": WriteContainer(a[1], a[2]); break;
            case "read": ReadContainer(a[1], a[2]); break;
        }
    }
}
