#!/bin/sh
# Compiles the KFD100's own firmware (fw/KFDtool in https://github.com/KFDtool/KFDtool) to
# WebAssembly for the simulator. Needs clang and wasm-ld.
# Usage: build-kfd100.sh PATH_TO_ORIGINAL_KFDTOOL_CLONE OUTPUT.wasm
set -e
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
cd "$1/fw/KFDtool"
cp main.c TwiProtocol.c SerialProtocol.c InfoData.c hal.c TwiProtocol.h SerialProtocol.h InfoData.h hal.h "$here"/kfd100-shim/* "$work"
cd - > /dev/null
mkdir -p "$work/USB_config" "$work/USB_API/USB_Common" "$work/USB_app"
for name in msp430.h driverlib.h USB_config/descriptors.h USB_API/USB_Common/usb.h USB_app/usbConstructs.h; do
  echo '#include "shim.h"' > "$work/$name"
done
# The chip's pointers take 4 bytes with the "restricted" data model that its project file sets,
# as in WebAssembly, and its information memory at 0x1880 stays free below the global base.
flags="--target=wasm32 -ffreestanding -nostdlib -O1 -w -fno-builtin -I$work"
clang $flags -Dmain=kfd_main -DhalInit=first_halInit -DspConnect=first_spConnect -DtwiInit=first_twiInit -c "$work/main.c" -o "$work/main.o"
clang $flags "-DbusySending=(*sim_busy())" -c "$work/TwiProtocol.c" -o "$work/twi.o"
for name in SerialProtocol InfoData hal shim; do clang $flags -c "$work/$name.c" -o "$work/$name.o"; done
wasm-ld --no-entry --global-base=65536 -z stack-size=32768 --export=run --export=pin_interrupt --export=timer_interrupt \
  --export=timer_period --export=timer_cleared --export=__stack_pointer --export-memory -o "$2" "$work"/*.o
