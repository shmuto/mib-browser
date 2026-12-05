# Test data

Nothing here ships in the build; only `public/sample-mibs/SAMPLE-MIB.txt` is deployed.

- `mibs/`: handwritten fixtures, one edge case each (the header comment of every file says which). Enterprise `99999`. `tests/fixtures.test.ts` asserts what each one must produce.
- `generate-large-corpus.mjs`: writes a synthetic corpus for profiling (enterprise `900000+`, git-ignored `generated/` by default).

```bash
node test-data/generate-large-corpus.mjs 400 150   # ~62k nodes, ~20 MB
```

To profile in the browser, drop the generated folder onto the app with the DevTools Performance panel recording, exercise Expand All, scrolling and search, and reload with `?reset=true` between runs to start from an empty IndexedDB. For library-level timings use `bun run bench`.
