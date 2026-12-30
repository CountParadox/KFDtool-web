# Generates reference results from the desktop build (build the solution in Release first).
# All keys here are throwaway test values.
$ErrorActionPreference = 'Stop'
$bin = Join-Path $PSScriptRoot '..\sw\control\KFDtool.Gui\bin\Release'
foreach ($n in 'NLog','KFDtool.Shared','KFDtool.Adapter','KFDtool.P25','KFDtool.Container') { Add-Type -Path (Join-Path $bin "$n.dll") }
$p25 = [KFDtool.P25.Kmm.KmmFrame].Assembly
function ConvertTo-Hex($b) { [BitConverter]::ToString([byte[]]$b).Replace('-', '') }
function ConvertFrom-Hex($s) { ,[KFDtool.Shared.Utility]::ByteStringToByteList($s) }

$crc = $p25.GetType('KFDtool.P25.ThreeWire.CRC16').GetMethod('CalculateCrc')
$frame = [KFDtool.P25.ThreeWire.ThreeWireProtocol].GetMethod('CreateKmmFrame', [Reflection.BindingFlags]'NonPublic,Instance')
$twp = [Runtime.Serialization.FormatterServices]::GetUninitializedObject([KFDtool.P25.ThreeWire.ThreeWireProtocol])
function Invoke-Raw($method, $target, $arg) { $a = New-Object object[] 1; $a[0] = $arg.PSObject.BaseObject; ,$method.Invoke($target, $a) }
function Get-Wire($kmm) { $l = New-Object "Collections.Generic.List[byte]"; $l.AddRange([byte[]]$kmm); ConvertTo-Hex (Invoke-Raw $frame $twp $l).ToArray() }

$aes = '00112233445566778899AABBCCDDEEFF102132435465768798A9BACBDCEDFE0F'
$kekHex = '0F1E2D3C4B5A69788796A5B4C3D2E1F000102030405060708090A0B0C0D0E0F1'
$des = '1023456789ABCDEF'; $adp = '6162637071'

function New-Modify($keyset, $alg, $items, $kek) {
  $m = New-Object KFDtool.P25.Kmm.ModifyKeyCommand
  $m.KeysetId = $keyset; $m.AlgorithmId = $alg
  if ($kek) { $k = New-Object KFDtool.P25.TransferConstructs.CmdKeyItem; $k.AlgorithmId = 0x84; $k.KeyId = 0xF00D; $k.Key = (ConvertFrom-Hex $kek); $m.Kek = $k }
  foreach ($i in $items) { $x = New-Object KFDtool.P25.Kmm.KeyItem; $x.SLN = $i[0]; $x.KeyId = $i[1]; $x.Key = (ConvertFrom-Hex $i[2]).ToArray(); $x.KEK = $i[3]; $x.Erase = $i[4]; $m.KeyItems.Add($x) }
  Get-Wire (New-Object KFDtool.P25.Kmm.KmmFrame($m)).ToBytes()
}
$inv = New-Object KFDtool.P25.Kmm.InventoryCommandListActiveKeys; $inv.InventoryMarker = 0x012345; $inv.MaxKeysRequested = 78
$frames = [ordered]@{
  keysets = Get-Wire (New-Object KFDtool.P25.Kmm.KmmFrame(New-Object KFDtool.P25.Kmm.InventoryCommandListActiveKsetIds)).ToBytes()
  keys = Get-Wire (New-Object KFDtool.P25.Kmm.KmmFrame($inv)).ToBytes()
  zeroize = Get-Wire (New-Object KFDtool.P25.Kmm.KmmFrame(New-Object KFDtool.P25.Kmm.ZeroizeCommand)).ToBytes()
  aes = New-Modify 1 0x84 @(@(101, 0x1234, $aes, $false, $false), @(102, 0x6163, $aes, $false, $false)) $null
  des = New-Modify 2 0x81 @(,@(5, 7, $des, $false, $false)) $null
  adp = New-Modify 255 0xAA @(,@(61440, 7, $adp, $true, $false)) $null
  erase = New-Modify 1 0x81 @(,@(101, 65535, 'FFFFFFFFFFFFFFFF', $false, $true)) $null
  aesKek = New-Modify 1 0x84 @(,@(101, 0x1234, $aes, $false, $false)) $kekHex
  desKek = New-Modify 1 0x81 @(,@(101, 0x1234, $des, $false, $false)) $kekHex
}

$rng = New-Object Random 42
$crcs = foreach ($n in 0, 1, 2, 17, 255, 512) { $b = New-Object byte[] $n; $rng.NextBytes($b); [ordered]@{ data = ConvertTo-Hex $b; crc = ConvertTo-Hex (Invoke-Raw $crc $null $b) } }
$parity = foreach ($n in 1..20) { $b = New-Object byte[] 8; $rng.NextBytes($b); [ordered]@{ data = ConvertTo-Hex $b; fixed = ConvertTo-Hex ([KFDtool.P25.Generator.KeyGenerator]::FixupKeyParity($b)) } }

# key grouping, over a mix of algorithms, keysets, types and enough keys to split
$list = New-Object 'Collections.Generic.List[KFDtool.P25.TransferConstructs.CmdKeyItem]'
$partIn = foreach ($n in 0..99) {
  $alg = @(0x84, 0x81, 0xAA)[$rng.Next(3)]; $len = @{ 0x84 = 32; 0x81 = 8; 0xAA = 5 }[$alg]
  $k = New-Object KFDtool.P25.TransferConstructs.CmdKeyItem
  $k.UseActiveKeyset = $rng.Next(2) -eq 0; $k.KeysetId = $rng.Next(1, 4); $k.Sln = $n; $k.IsKek = $rng.Next(5) -eq 0; $k.KeyId = $n; $k.AlgorithmId = $alg; $k.Key = (ConvertFrom-Hex ('00' * $len)); $list.Add($k)
  [ordered]@{ useActiveKeyset = $k.UseActiveKeyset; keysetId = $k.KeysetId; sln = $n; isKek = $k.IsKek; algorithmId = $alg; length = $len }
}
$parts = foreach ($max in 512, 250) { [ordered]@{ max = $max; groups = @([KFDtool.P25.Partition.KeyPartitioner]::PartitionKeys($list, $max) | ForEach-Object { ($_ | ForEach-Object { $_.Sln }) -join ',' }) } }

$cases = New-Object Collections.ArrayList
foreach ($alg in 0, 4, 0x41, 0x80, 0x81, 0x83, 0x84, 0x85, 0x9F, 0xAA) { foreach ($key in $aes, $des, $adp, '0101010101010101', 'FEFEFEFEFEFEFEFE', 'E0FEFEE0F1FEFEF1', '0000000000000000', '0123456789ABCDEF', ('00' * 32), ('0123456789ABCDEF' * 4), '0123456789', '0001020304') { [void]$cases.Add(@(1, 101, $false, 5, $alg, $key)) } }
foreach ($sln in -1, 0, 1, 4095, 4096, 61439, 61440, 65535, 65536) { foreach ($kek in $false, $true) { [void]$cases.Add(@(1, $sln, $kek, 5, 0x84, $aes)) } }
foreach ($ks in 0, 255, 256) { [void]$cases.Add(@($ks, 101, $false, 5, 0x84, $aes)) }
foreach ($id in -1, 0, 65535, 65536) { [void]$cases.Add(@(1, 101, $false, $id, 0x84, $aes)) }
$valid = foreach ($c in $cases) { $r = [KFDtool.P25.Validator.FieldValidator]::KeyloadValidate($c[0], $c[1], $c[2], $c[3], $c[4], (ConvertFrom-Hex $c[5])); [ordered]@{ keysetId = $c[0]; sln = $c[1]; isKek = $c[2]; keyId = $c[3]; algorithmId = $c[4]; key = $c[5]; level = @{ Success = 'ok'; Warning = 'warning'; Error = 'error' }["$($r.Item1)"] } }

# a container written by the desktop code
$inner = [KFDtool.Container.ContainerUtilities]::CreateInnerContainer()
$rows = @(@('Dispatch & <Ops> "A"', $true, 1, 101, 'Auto', 4660, 0x84, $aes), @("Caf$([char]0xE9) 2", $false, 3, 61440, 'Kek', 7, 0x81, $des), @('Low', $false, 2, 9, 'Tek', 65535, 0xAA, $adp))
foreach ($r in $rows) { $k = New-Object KFDtool.Container.KeyItem; $k.Id = $inner.NextKeyNumber++; $k.Name = $r[0]; $k.ActiveKeyset = $r[1]; $k.KeysetId = $r[2]; $k.Sln = $r[3]; $k."KeyType$($r[4])" = $true; $k.KeyId = $r[5]; $k.AlgorithmId = $r[6]; $k.Key = $r[7]; $inner.Keys.Add($k) }
$g = New-Object KFDtool.Container.GroupItem; $g.Id = 1; $g.Name = 'Patrol'; $g.Keys = New-Object 'Collections.Generic.List[int]'; $g.Keys.Add(1); $g.Keys.Add(3); $inner.Groups.Add($g); $inner.NextGroupNumber = 2
$pw = "correct horse $([char]0xE9)"
$outer = [KFDtool.Container.ContainerUtilities]::CreateOuterContainer($pw)
$file = [KFDtool.Container.ContainerUtilities]::EncryptOuterContainer($outer.Item1, $inner, $outer.Item2)

# keyset, RSI and KMF messages, and how the desktop code reads the radio's answers
function Get-Kmm($body) { Get-Wire ([KFDtool.P25.Kmm.KmmFrame]::new($body)).ToBytes() }
function New-Body($type, $props) { $b = New-Object "KFDtool.P25.Kmm.$type"; foreach ($p in $props.Keys) { $b.$p = $props[$p] }; $b }
$config = [ordered]@{
  tagging = Get-Kmm (New-Body InventoryCommandListKeysetTaggingInfo @{}); rsis = Get-Kmm (New-Body InventoryCommandListRsiItems @{})
  kmfRsi = Get-Kmm (New-Body InventoryCommandListKmfRsi @{}); mnp = Get-Kmm (New-Body InventoryCommandListMnp @{})
  changeRsi = Get-Kmm (New-Body ChangeRsiCommand @{ RsiOld = 1234567; RsiNew = 0xABCDEF; MessageNumber = 0x6163 })
  changeover = Get-Kmm (New-Body ChangeoverCommand @{ KeysetIdSuperseded = 1; KeysetIdActivated = 254 })
  loadConfig = Get-Kmm (New-Body LoadConfigCommand @{ KmfRsi = 9999999; MessageNumberPeriod = 65535 })
}
function Read-Reply([int]$id, $body) {
  $b = ConvertFrom-Hex $body; $n = $b.Count + 7
  $hex = ('{0:X2}{1:X4}00FFFFFFFFFFFF' -f $id, $n) + $body
  $script:replyHex = $hex
  ([KFDtool.P25.Kmm.KmmFrame]::new($false, [byte[]](ConvertFrom-Hex $hex).ToArray())).KmmBody
}
$replies = [ordered]@{}
$r = Read-Reply 0x0E '0B000312D687000598968100096162630070'; $replies.rsis = [ordered]@{ kmm = $replyHex; want = @($r.RsiItems | ForEach-Object { ,@([int]$_.RSI, $_.MessageNumber) }) }
$r = Read-Reply 0x0E 'FF98967F'; $replies.kmfRsi = [ordered]@{ kmm = $replyHex; want = $r.KmfRsi }
$r = Read-Reply 0x0E 'FE8001'; $replies.mnp = [ordered]@{ kmm = $replyHex; want = $r.MessageNumberPeriod }
$r = Read-Reply 0x04 '0112D687ABCDEF02'; $replies.changeRsi = [ordered]@{ kmm = $replyHex; want = @($r.RsiOld, $r.RsiNew, $r.Status) }
$r = Read-Reply 0x06 '0101FE'; $replies.changeover = [ordered]@{ kmm = $replyHex; want = @($r.KeysetIdSuperseded, $r.KeysetIdActivated) }
$r = Read-Reply 0xFC '98967F616307'; $replies.loadConfig = [ordered]@{ kmm = $replyHex; want = @($r.RSI, $r.MN, $r.Status) }
$r = Read-Reply 0x0E 'F9000206010053455420303184020050524F44'; $replies.tagging = [ordered]@{ kmm = $replyHex; want = @($r.KeysetItems | ForEach-Object { ,@($_.KeysetId, $_.KeysetType, $_.KeysetName) }) }

$out = [ordered]@{ config = $config; replies = $replies; aes = $aes; des = $des; adp = $adp; kek = $kekHex; frames = $frames; crc = @($crcs); parity = @($parity); partitionKeys = @($partIn); partitions = @($parts); validation = @($valid)
  container = [ordered]@{ password = $pw; file = [Convert]::ToBase64String($file); innerXml = [KFDtool.Container.ContainerUtilities]::SerializeInnerContainer($inner).DocumentElement.OuterXml } }
[IO.File]::WriteAllText((Join-Path $PSScriptRoot 'vectors.json'), ($out | ConvertTo-Json -Depth 8 -Compress))
"wrote $($cases.Count) validation cases, $($frames.Count) frames"
