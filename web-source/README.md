# KFDtool in the browser

A browser version of [KFD-AVR](https://github.com/omahacommsys/KFDtool) (KFDtool 1.8.8, commit fe4dcaf), for a KFDshield on an Arduino.
It's one file, `KFDtool in the browser.html`, and it needs no installation and no web server.

## Opening it

1. Copy `KFDtool in the browser.html` to the computer and open it in Microsoft Edge or Google Chrome.
2. If the Arduino has no KFD-AVR firmware yet, use "Put firmware on an Arduino".
3. Press Connect, pick the Arduino's port, then start with "Check shield and radio".

Web Serial needs Chrome or Edge 89 or later on a computer. Firefox lists it from version 151, untested here. Safari doesn't have it.

## What it covers

Load a key, load keys and groups from a key file (with or without an AES-256 KEK), erase a key, erase all keys, list keys, list and change
keysets, RSI and KMF configuration, acting as a radio for another key loader, shield self test and details, detecting a radio, DES parity,
and making and editing the same encrypted `.ekc` key files as the Windows app.

Not covered: loading over IP (browsers can't send UDP), the original KFD100 adapter and its firmware updates, and the Elite and Harris DKF exports.

## Firmware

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

Nothing here has touched a real shield or radio. Everything ran against the real `kfd-avr` firmware, compiled for an Uno, on a simulated
ATmega328P (avr8js), with a simulated radio on its data line. All keys were made up.

| Test | What it does |
| --- | --- |
| `test/vectors.mjs` | 5,706 messages, key splits and key checks against the original C# code's output |
| `test/compare.mjs` | 24 jobs run with the original C# code and with this code: every byte sent to the shield is the same |
| `test/emulator.mjs` | Two simulated Unos wired together, one loading and one acting as the radio, in three mixes of the original and this |
| `test/flash.mjs` | Writes the firmware to a simulated Uno, Nano and Mega 2560 running Arduino's own bootloaders, and to a stand-in for the Leonardo and Micro |
| `test/page.mjs` | The page before it could write firmware, clicked through in Chrome 113, Chrome 153 and Edge 159 on Linux, with a stand-in for the serial port |

The simulated radio was written from the protocol, so it can't show what an APX does differently.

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

## Licence

MIT, from KFDtool. See `LICENSE.txt`: Copyright 2019-2020 KFDtool, LLC; 2021-2023 Natalie Moore; 2023 Ilya Smirnov.
The AES key wrap follows `ModifyKeyCommand.cs`, which also names Bryan Biedenkapp N2PLL (2023).
Not made or endorsed by the KFDtool authors.
