# Developer setup

The mobile app uses Expo / React Native with a native Rust component.
Use the Node and platform toolchain versions pinned in the
[Android APK workflow](../.github/workflows/android-apk.yml) and
[iOS device workflow](../.github/workflows/ios-device-app.yml).
The JavaScript dependency graph is in [package-lock.json](../package-lock.json);
the Rust compiler is specified in [rust-toolchain.toml](../rust-toolchain.toml).
Python 3 is required for the SQLite integration tests; native iOS builds
require macOS with Xcode.

## Install and validate

From the repository root:

```bash
npm ci
npm run release:check
npx expo install --check
npm run doctor
npm run lint
npm run typecheck
npm test
npm audit
npm run audit:production
npm run audit:ruby-build:self-test
npm run warnings:self-test
npm run warnings:ios-self-test
npm run warnings:ios-pods-self-test
npm run warnings:gradle-self-test
npm run warnings:source
npm run rust:fmt
npm run rust:clippy
npm run rust:test
```

With the locked Ruby toolchain installed (`bundle install`), run
`npm run audit:ruby-build`. See the [quality policy](QUALITY.md) for the
build warning and dependency gates.

See [Transparent synchronization](TRANSPARENT-SYNC.md) for the subscription
protocol, recovery rules and opt-in Mainnet benchmark.

## Versioning and distribution

`npm version <major.minor.patch> --no-git-tag-version` synchronizes application
and native versions and the README’s version badge. It does not create a tag.
See the [release process](RELEASE.md) for signed Android APKs, Google Play
bundles and unsigned iOS device IPAs. Write release-specific changes in the
[release notes](https://github.com/NitoNetwork/nito-wallet-mobile/releases), not the README.
