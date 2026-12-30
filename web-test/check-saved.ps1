# Opens a container saved by the web app using the desktop app's own code, and
# prints what it read. Input on stdin: {"file": base64, "password": base64 UTF-8}
$ErrorActionPreference = 'Stop'
$in = [Console]::In.ReadToEnd() | ConvertFrom-Json
$bin = Join-Path $PSScriptRoot '..\sw\control\KFDtool.Gui\bin\Release'
foreach ($n in 'NLog','KFDtool.Shared','KFDtool.Container') { Add-Type -Path (Join-Path $bin "$n.dll") }
$r = [KFDtool.Container.ContainerUtilities]::DecryptOuterContainer([Convert]::FromBase64String($in.file), [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($in.password)))
$xml = [KFDtool.Container.ContainerUtilities]::SerializeInnerContainer($r.Item2).DocumentElement.OuterXml
[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($xml))
