# png-squeeze-01-run-20261127

A lossless PNG compressor entry for the make.fun "Squeeze screenshots into the smallest PNG, 27 November 2026" bounty ($100 in USDC).

## Run

```sh
MAKEFUN_INPUT_DIR=<input> MAKEFUN_OUTPUT_DIR=<output> node main.ts
```

Reads each instance's `image.png` from `<input>/<id>/`, writes the decoded, re-compressed lossless PNG to `<output>/<id>/image.png`.

Licence: MIT — see LICENSE.
