# KFDtool in the browser

An unofficial browser version of KFDtool, for loading P25 keys through a KFDshield with
KFD-AVR firmware or an original KFD100. It is live at <https://countparadox.github.io/KFDtool-web/>.

**It has not been tested on a real adapter or radio.** Try it with throwaway keys on a
radio you can afford to have erased.

The site is one file, `index.html`. It is built from `web-source/` in the repository, whose
README lists what it covers, how it was tested, and where it differs from the Windows app.

## Requirements

Chrome or Edge on a computer, and an adapter built on an Arduino Uno, Nano, Mega 2560,
Leonardo or Micro, or an original KFD100. The page can put the KFD-AVR firmware on an
Arduino. It doesn't update a KFD100's firmware.

## Security

Keys are handled only in the browser tab. A content security policy stops the page from
making network requests, and keys are only written to the key file you save. As with any
website, you are trusting whoever hosts it. To avoid that, save `index.html` and open it
from your own disk.

`sw.js` only removes the offline copy that an earlier version of this site kept.

## Development

`web/index.html` is the page that the "build web" workflow makes from `web-source/` and
`fw/`: download `web` from a finished run, under Actions. Its
security policy holds hashes of its script and style, so don't edit it by hand.

`web-test/` compares the code with results from the Windows app and clicks through the page:

1. Build `sw/control/KFDtool.sln` in Release mode, on Windows.
2. Run `powershell -ExecutionPolicy Bypass -File web-test/serve.ps1`.
3. Open <http://localhost:8123/web-test/>.

`web-test/make-vectors.ps1` regenerates the Windows app's results.

To publish, push the contents of `web/` to the `gh-pages` branch:

    git subtree split --prefix web -b gh-pages
    git push origin gh-pages
