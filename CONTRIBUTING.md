# Contributing

Use Node 24 and npm. Open a pull request with the behavior change, its test and any change to the documented backend contract.

```sh
npm ci
npm test
npx --no-install playwright install chromium firefox
npm run test:browser
npm run test:pack
npm audit --audit-level=high
```

Edit TypeScript under `src/`. Commit the regenerated `dist/` from `npm run build` so Git installs use the reviewed module and declarations. CI checks that a clean build reproduces both.

## Releasing

A maintainer updates the package and lockfile version, merges the reviewed change, and tags the passing main commit as `vX.Y.Z`. The release job verifies the version, builds and tests the package, and attaches the tested tarball and checksum to the GitHub Release. Consumers can pin that commit immediately. GitHub is the distribution channel.
