# Markdown renderer

The web app links to the Markdown parser source under `words/`. It uses the TypeScript core,
WebAssembly text, data files and WAT tools from revision
`7c04b7f185a34ab3fd80aec53e7e6b9fb780619d`. See `THIRD_PARTY_LICENSES.txt` at the
repository root for provenance and `words/LICENSE.md` and `words/NOTICE.md` for licensing.

After installing workspace dependencies, run these from the repository root.

```sh
node scripts/build-pierre-words.ts --rebuild
node scripts/build-pierre-words.ts --verify
```

The first command compiles the parser with the locked versions of WABT, Binaryen and
TypeScript. The second checks package metadata, license and notice files, the parser
and its JavaScript wrapper, and verifies that the module imports no host functions.
Both commands work offline after dependency installation.

The build uses `words/tables/unicode-17.json` to keep case folding and character width
independent of the installed Node version. Regenerate the table with
`node apps/web/deps/words/scripts/unicode.ts` on a Node build with Unicode 17.0.

## Optional parser flags

- `singleTilde: false`: only `~~` strikes.
- `windowsPaths`: backslashes in Windows drive paths stay.
- `codeMeta`: code fence info after the language becomes `data-meta`.
- `sourcePositions`: `data-sourcepos` byte ranges on list items, links, images, code blocks, math and directives.
- `directives`: the named remark-directive text and leaf directives.
- `escapeHtml`: raw HTML renders as escaped text.
- `leadingWhitespace`: spaces typed at the start of paragraph lines show, in `data-leading-whitespace` spans.
- `texDelimiters`: with `math`, `\(…\)` and `\[…\]` are math.
- `autolinkBoundaries`: end ASCII bare URLs before CJK/Arabic punctuation and keep trailing `_`/`~` when not closing emphasis.
