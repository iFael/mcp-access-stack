# Administrative Worker asset comparison (offline)

`compareOffAssets(archive, expected)` in
`tooling/testing/edge-plan-off-assets.mjs` compares a ZIP buffer with separately
reviewed `sourceSha`, `archiveBytes`, `archiveSha256`, `moduleSha256`, `cssSha256`
and `configSha256`. Use the ZIP digest and byte count for the original artifact.
Do not recompress it or obtain the expected hashes from its own `build.json`.
The caller must independently authenticate the repository, source, main CI,
first-attempt planning run, artifact identity, retention and expected bytes.
The ZIP cannot establish those facts.

The reader accepts exactly the three regular files emitted by `--pack-off`.
It checks canonical `build.json` bytes including the final LF, the module,
the stylesheet and the pinned configuration digest. The configuration file
itself is outside the ZIP. Checks run in memory. The comparison profile allows
single-disk ZIP32, stored or deflated members in directory order, optional
signed data descriptors, no extra fields or comments and no unused spans.
Limits are 16 MiB for the ZIP and module, 1 MiB for CSS and 4 KiB for metadata.
An unsupported container stays blocked pending review.

On `local_match`, both fields under `comparisonOnly` use SHA-256 of the UTF-8
bytes of compact `JSON.stringify` output in the order below, without a newline.
The path is `/assets/update-control.css` and lengths count bytes.

- `treeSha256` follows `pinnedManifest` with
  `[{bytes: size, mime: "text/css", path, sha256: cssSha256}]`.
- `uploadMapSha256` covers `{[path]: {hash, size}}`. Wrangler 4.135.0 derives
  `hash` from the first 32 lowercase hexadecimal characters of BLAKE3 over
  the standard padded Base64 text of the CSS followed by the literal `css`.
  The upload-session request separately wraps this map in `{manifest}`.

V5 checks the syntax of `manifestSha256`. Its private module-and-assets
contract does not specify which bytes that field must bind. Neither local
digest is eligible for that field. Do not use this comparison to reserve,
publish, retry or waive a provider check. Even a match leaves provenance and
publisher exclusion unverified and the provider manifest and alias inventory
unknown. A fully self-consistent substitute ZIP can also yield a local match.

The tests use the locked `playwright-core/lib/utilsBundle` ZIP helpers and
`blake3-wasm` from the full workspace installation. Run with Node 26.10.0
from the repository root. The comparison has no CLI or network transport.

```sh
node --permission --allow-fs-read="$PWD/tooling/testing" \
  --allow-fs-read="$PWD/node_modules" \
  --allow-fs-read="$(realpath node_modules/playwright-core)" \
  --allow-fs-read="$(realpath node_modules/blake3-wasm)" \
  tooling/testing/edge-plan-off-assets.test.mjs
```
