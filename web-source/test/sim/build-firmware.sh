#!/bin/sh
# Compiles fw/ino/kfd-avr for an Uno. Needs gcc-avr, avr-libc and arduino-core-avr.
# Usage: build-firmware.sh PATH_TO_KFDTOOL_CLONE OUTPUT.hex [PROTOCOL_MINOR_VERSION]
set -e
core=/usr/share/arduino/hardware/arduino/avr
work=$(mktemp -d)
cp "$1"/fw/ino/kfd-avr/* "$work"
if [ -n "$3" ]; then sed -i "s/VER_AP_MINOR 0x../VER_AP_MINOR 0x0$3/" "$work/Versions.h"; fi
cp "$work/kfd-avr.ino" "$work/kfd-avr.cpp"
flags="-mmcu=atmega328p -DF_CPU=16000000L -DARDUINO=10819 -DARDUINO_AVR_UNO -DARDUINO_ARCH_AVR -I$core/cores/arduino -I$core/variants/standard -I$core/libraries/EEPROM/src -Os -w -ffunction-sections -fdata-sections -flto"
for f in "$core"/cores/arduino/*.c; do avr-gcc $flags -std=gnu11 -c "$f" -o "$work/$(basename "$f").o"; done
avr-g++ $flags -std=gnu++11 -fpermissive -fno-exceptions -fno-threadsafe-statics -Wl,--gc-sections -o "$work/fw.elf" "$work"/*.cpp "$core"/cores/arduino/*.cpp "$work"/*.o -lm
avr-objcopy -O ihex -R .eeprom "$work/fw.elf" "$2"
