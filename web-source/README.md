# KFDtool in the browser

A browser version of [KFD-AVR](https://github.com/omahacommsys/KFDtool) (KFDtool 1.8.8, commit fe4dcaf), for a KFDshield on an Arduino
or an original KFD100.
It's one file, `KFDtool in the browser.html`, and it needs no installation and no web server.

## Opening it

1. Copy `KFDtool in the browser.html` to the computer and open it in Microsoft Edge or Google Chrome.
2. If the Arduino has no KFD-AVR firmware yet, use "Put firmware on an Arduino".
3. Press Connect, pick the adapter's port, then follow "First test" on the Help screen.

Web Serial needs Chrome or Edge 89 or later on a computer. Firefox lists it from version 151, untested here. Safari doesn't have it.

## What it covers

Load a key, load keys and groups from a key file (with or without an AES-256 KEK), erase a key, erase all keys, list keys, list and change
keysets, RSI and KMF configuration, acting as a radio for another key loader, adapter self test and details, detecting a radio, DES parity,
and making and editing the same encrypted `.ekc` key files as the Windows app.

Not covered: loading over IP (browsers can't send UDP), firmware updates for the KFD100, and the Elite and Harris DKF exports.

## First test

These steps are also on the page's Help screen. Steps 1 to 5 load and change nothing in the radio.

1. Close the Windows KFDtool if it's open. Plug in the adapter with no radio attached.
2. Press Connect at the top and pick the adapter's port. A KFD100 may show up as "KFDtool" or as a USB serial device.
3. Open "Check adapter and radio". Press Adapter details, then Self test. A KFD100 should show firmware 1.3.0 and protocol 1.0.0.
4. Attach the radio with its keyload cable, switch it on and press Detect radio.
5. Open "Keys in the radio" and press Read key list.
6. Only on a radio you can afford to have erased: open "Load a key", choose an SLN that isn't in the list, press Generate, then Load key.
   Read the key list again to see it there, then erase it with "Erase a key".

If a step fails, stop there. Open the Log screen, press Copy log and send all of it, with the step you were on, the radio model and what the page said.
Do this before you close or reload the page, because that empties the log. The log never holds key bytes, but it does show key IDs, SLNs, RSIs and which browser you use.

## The two kinds of adapter

The page finds out by itself which adapter is on the port. The KFD100 is recognised by the USB numbers in its firmware (2047:0A7C).
Any other port is asked as a KFDshield first, then as a KFD100.

| | KFDshield (KFD-AVR 1.8.8) | KFD100 (firmware 1.3.0) |
| --- | --- | --- |
| Packets on the serial line | Start 61, end 63 | Start and end both 61 |
| Protocol | 2.2.0, many bytes per command | 1.0.0, one byte per command |

A KFD100 can lose track of which 61 is a start. The page then sends 200 zeros, which its firmware drops, and it's back in step.

Firmware updates for the KFD100 are left out on purpose. They go through a separate USB update mode and not the serial port, and one that stops
halfway leaves the adapter without working firmware until it's written again. That can't be tried out without a KFD100. The desktop code for it is also under
the GPL (InnovasubBSL430), which doesn't fit this page's MIT licence. 1.3.0, from December 2019, is the newest in the KFDtool repository. The Windows app can install it.

## Firmware for an Arduino

The page can write KFD-AVR to an Arduino Uno, Nano, Mega 2560, Leonardo or Micro, through the bootloader the board came with.
It checks the chip first, reads everything back afterwards, and never writes to the bootloader, so a failed attempt can be repeated.

It doesn't compile anything itself. `.github/workflows/build-web.yml` compiles `fw/ino/kfd-avr` with the Arduino tools, and the page holds the results.
For changed firmware, such as other pins in `hal.h`:

1. Fork the repository, switch on Actions in the fork, and commit your change to `fw/ino/kfd-avr`.
2. Open the finished "build web" run under Actions, and download `web` from it (this needs a GitHub account).
3. It holds the page with your firmware inside, and the `.hex` files, which "My own .hex file" accepts.

## Keys

The page's content security policy blocks every network request. Keys are only written to the `.ekc` file you save.
The log hides all key bytes. Key boxes are not password boxes, so the browser doesn't offer to store them.

## What was tested, and what wasn't

Nothing here has touched a real KFDshield, KFD100 or radio. For the shield, everything ran against the real `kfd-avr` firmware, compiled for an Uno,
on a simulated ATmega328P (avr8js). For the KFD100, it ran against the adapter's own firmware sources, compiled to WebAssembly with stand-ins for
the chip and its USB. Both had a simulated radio on the data line. All keys were made up.

| Test | What it does |
| --- | --- |
| `test/vectors.mjs` | 5,706 messages, key splits and key checks against the original C# code's output |
| `test/compare.mjs` | 24 jobs run with the original C# code and with this code, on a KFDshield and on a KFD100: every byte sent to the adapter is the same |
| `test/adapters.mjs` | Recognising each adapter, and getting a KFD100 back in step after lost bytes |
| `test/emulator.mjs` | Two simulated Unos, and two KFD100s, wired together, one loading and one acting as the radio, in three mixes of the original and this |
| `test/flash.mjs` | Writes the firmware to a simulated Uno, Nano and Mega 2560 running Arduino's own bootloaders, and to a stand-in for the Leonardo and Micro |
| `test/page.mjs` | The page clicked through with each adapter in Chrome 113, Chrome 153 and Edge 159 on Linux, with a stand-in for the serial port |

The simulated radio was written from the protocol, so it can't show what an APX does differently.
With a KFD100, each byte is its own command and answer over USB. The simulation can't show how fast a real browser does that, or whether a radio minds the pauses.

## Where it differs from the Windows app on purpose

- An activation time in the keyset list is read from the bytes where it belongs. The original reads one byte too late.
- Loads under a KEK are split by the size of the encrypted key. The original can make messages that are too long, and turns a 5 byte ADP key into nonsense; here ADP under a KEK is refused.
- Refusals from the radio are shown. The original fails while writing that message ("Format String can be only…").
- Group RSIs can be added and deleted.
- If the radio accepts a key but doesn't close the session properly, that's a warning and not a failure.

## Building

The workflow does this. By hand, put the compiled `uno.hex`, `nano.hex`, `mega.hex`, `leonardo.hex` and `micro.hex` in `src/firmware`, then:

    npm install && npm run build

The tests need the original code too: `test/original/build.sh PATH_TO_KFDTOOL_CLONE`, then `mono original.exe vectors > vectors.jsonl` in that folder.
The KFD100 needs `test/sim/build-kfd100.sh PATH_TO_ORIGINAL_KFDTOOL_CLONE test/sim/kfd100.wasm`, made from https://github.com/KFDtool/KFDtool.
Set `KFD_ADAPTER=kfd100` to run `compare`, `emulator` and `page` with it.

## Licence

MIT, from KFDtool. See `LICENSE.txt`: Copyright 2019-2020 KFDtool, LLC; 2021-2023 Natalie Moore; 2023 Ilya Smirnov.
The AES key wrap follows `ModifyKeyCommand.cs`, which also names Bryan Biedenkapp N2PLL (2023).
Not made or endorsed by the KFDtool authors.
