# KFDtool Web

An unofficial browser version of KFDtool. It loads P25 keys through a KFD adapter using
Web Serial, with nothing to install. It is plain HTML, CSS and JavaScript with no
dependencies and no build step.

**It has been tested against a simulated radio, not yet against real hardware.** Try it with
throwaway keys on a radio you can afford to have erased.

## What it does

- Load keys, clear or encrypted with an AES-256 KEK
- View and erase the keys in a radio
- Create, open, edit and save the desktop app's encrypted key containers (`.ekc`)
- Adapter information and self-test

It does not do DLI (IP) keyloading, adapter firmware updates, KMF/RSI settings, keyset
changeover, radio emulation or DKF export. Use the desktop app for those.

## Requirements

Chrome or Edge on a computer, and an adapter that already has KFDtool firmware.

## Security

Keys are handled only in the browser tab. A content security policy stops the page from
making network requests, and nothing is stored unless you save a container. As with any
website, you are trusting whoever hosts it. To avoid that, host this folder yourself.

## Development

From the repository root, on Windows:

1. Build `sw/control/KFDtool.sln` in Release mode.
2. Run `powershell -ExecutionPolicy Bypass -File web-test/serve.ps1`.
3. Open <http://localhost:8123/web/?demo> for the page with a simulated radio, or
   <http://localhost:8123/web-test/> for the tests.

The tests compare messages, validation and containers with results from the desktop code.
`web-test/make-vectors.ps1` regenerates those results.

To publish, push the contents of `web/` to the `gh-pages` branch:

    git subtree split --prefix web -b gh-pages
    git push origin gh-pages
