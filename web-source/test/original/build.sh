#!/bin/sh
# Compiles the original KFDtool libraries, unchanged, with the harness. Needs mono.
# Usage: build.sh PATH_TO_KFDTOOL_CLONE
set -e
cd "$(dirname "$0")"
C="$1/sw/control"
mcs -out:original.exe -nowarn:0169,0649,0414,0168,0219 -r:System.Security.dll -r:System.Xml.dll -r:System.Xml.Linq.dll -r:System.Core.dll -r:System.Data.dll \
  Harness.cs Shims.cs $(find "$C/KFDtool.P25" "$C/KFDtool.Container" "$C/KFDtool.Shared" "$C/KFDtool.Adapter/Protocol" -name '*.cs' ! -name AssemblyInfo.cs) "$C/KFDtool.Adapter/Device/TwiKfdDevice.cs"
