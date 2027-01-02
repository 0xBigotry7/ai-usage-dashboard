# macOS packaging, signing, and Homebrew

The app has two distribution levels. Releases today are at the first; the
second is planned. Keep their claims separate:

| Artifact | Signature | Where it is used | State |
| --- | --- | --- | --- |
| `npm run build:menubar`, and the release zip made from it | Ad-hoc | Local builds, the GitHub release asset and the zip inside the npm package. First-time users must allow the app in **Privacy & Security** | What ships today |
| Developer ID build | Developer ID Application, hardened runtime, secure timestamp, Apple notarization ticket | The same release asset, and a Homebrew cask | Planned; replaces the ad-hoc asset once every verification below passes |

An ad-hoc signature proves bundle integrity after the build. It does not
establish a publisher identity, satisfy Gatekeeper for public downloads, or
replace notarization.

## What a tagged release does today

Pushing a `v*` tag starts `.github/workflows/release.yml`. It has two jobs.

**build**, on a macOS runner with a token that can only read:

1. stops unless the tag is `v` plus the version in `package.json`, and
   `CHANGELOG.md` has a section for that version;
2. runs the dependency audit, `npm run check` and the Swift tests;
3. builds the app ad-hoc signed for Apple silicon and packs it with
   `scripts/package-app.sh` as
   `AI-Usage-Dashboard-Menu-Bar-<version>-adhoc.zip` with its `.sha256`;
4. packs the npm package with that zip inside, and starts the packed package to
   check that it serves the dashboard.

**publish**, which runs no code from the repository:

1. creates the GitHub release as a draft with the zip and the checksum;
2. publishes the npm package with a provenance statement. npm knows this
   workflow as the package's trusted publisher, so there is no token to keep; a
   fork skips this step;
3. makes the release public.

So a release that fails on the way stays a draft, and the app is offered only
once the npm package is out. If the publish job fails, fix the cause and run the
failed job again; it picks up the draft. Delete the draft to give up.

Installed copies of the app look for exactly this: the latest published
release, its app zip, and the checksum beside it. Keep both names in that shape,
or existing installs stop finding updates. Drafts and pre-releases are not
offered. The version comes from `package.json`, so raise it before tagging; a
tag such as `v1.2.3-rc1` is refused.

The publish job runs in an environment named `release`. Giving that environment
required reviewers in the repository settings makes every release wait for an
approval.

Until the Developer ID gate below is in place, first-time users have to allow
the app in **System Settings › Privacy & Security**.

## Credential-free packaging proof

The manual **macOS package proof** workflow in
`.github/workflows/macos-package-proof.yml`:

1. installs dependencies on a macOS runner;
2. builds the existing ad-hoc-signed application;
3. validates its property list and code signature;
4. packages it with `ditto`;
5. extracts the ZIP and verifies the packaged app's signature again;
6. generates a SHA-256 checksum;
7. uploads the ZIP and checksum as a short-lived workflow artifact.

It packs with the same script as a release, so the artifact is what a release
would attach. It never creates a GitHub Release, updates Homebrew, or claims
that the artifact is notarized. It needs no Apple certificate or repository secret and is safe to
run from a fork.

## Package checks

Start from a reviewed public checkout. Keep local adapters, account-specific
edits, settings, test captures and old app bundles out of that tree. The
macOS build copies the whole collector into the app. Review changes to
existing files as carefully as new filenames. The file list cannot prove
that every line in a provider is safe to publish.

Use Node.js 22.19+ for the locked build tools. Linux and macOS CI run
`npm run check`. After building the web pages, `npm run test:built` runs
`npm run verify:package` before it starts the packed CLI. To repeat that
check on the same build, run the following command.

```bash
npm run verify:package
```

The check asks npm for its offline dry-run file list. It allows public
runtime files named individually in `package.json`, browser assets, the two
pages, the package metadata, both READMEs, licenses and the single app zip.
It rejects extra runtime files, symlinks and unexpected package entries. It
also checks the public CLI configuration and the BurnBoard opt-in defaults.

For the full check on macOS, after the web build, run the following commands
in a clean checkout with Xcode selected.

```bash
npm run prebuilt:menubar
npm pack --dry-run
```

The normal `prepack` requires the app zip. It checks its version and file
list, then compares the embedded collector, manifest, notices and brand
resources byte for byte with the checkout. Signature verification remains a
separate release step. For web development only, `USAGE_HUB_ALLOW_INCOMPLETE_PACK=1`
can permit missing build output. It cannot waive file-list failures or
allow a mismatched app. Leave it unset for a release. Avoid `--ignore-scripts`
for distribution because it skips npm lifecycle checks.

## Local verification

```bash
npm ci
npm run build:menubar

APP="dist/AI Usage Dashboard Menu Bar.app"
plutil -lint "$APP/Contents/Info.plist"
xattr -cr "$APP"
codesign --verify --deep --strict --verbose=2 "$APP"
```

Finder or a file provider can attach `com.apple.FinderInfo` after a successful
build. Clearing non-code extended attributes before verification prevents that
metadata from being mistaken for signed bundle content. If verification still
fails after the cleanup, rebuild the app; do not ignore or suppress the result.

Launch the built app, and before preparing a release go through the window's
pages, the menu bar item and its popover, the notch panel on a screen with a
notch and on one without, manual refresh, the desktop widget, and launch at
login. Then switch the language once, to Arabic for the right-to-left layout.

## Developer ID release gate

Public distribution requires Apple Developer Program access and a
**Developer ID Application** certificate. Apple requires Developer ID-signed
code, hardened runtime, and a secure timestamp for the standard notarization
path. Follow Apple's
[notarization documentation](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution)
as the authority when it differs from this checklist.

The local build embeds the sandboxed WidgetKit extension, signs it first, then
signs the host. It uses an ad-hoc signature by default and accepts an optional
`USAGE_HUB_SIGN_IDENTITY` for local signing. For a release, verify the
extension's sandbox and outbound-network entitlements after signing. Open the
installed host and check all three sizes in the macOS widget gallery. The
distribution workflow also needs to:

1. remove extended attributes before signing;
2. sign any nested executable code first, then the application bundle;
3. use `codesign --options runtime --timestamp` with a Developer ID Application
   identity;
4. verify the signed bundle before uploading it;
5. package the submission with `ditto --norsrc -c -k --keepParent`;
6. submit with `xcrun notarytool ... --wait`;
7. inspect the notary log, staple the accepted ticket, and validate it;
8. create a fresh ZIP from the stapled app and generate a SHA-256 checksum;
9. download the published ZIP into a clean location and test that exact
   artifact.

Representative verification commands:

```bash
APP="dist/AI Usage Dashboard Menu Bar.app"

codesign --verify --deep --strict --verbose=2 "$APP"
xcrun stapler validate "$APP"
spctl --assess --type execute --verbose=2 "$APP"
```

Do not put a certificate, private key, App Store Connect key, notary password,
or base64-encoded credential in the repository. For local releases, store
notary credentials in Keychain through `notarytool`. For CI, use protected
repository or environment secrets and restrict release jobs to trusted tags.

## Architecture support

The current `npm run build:menubar` output targets the runner's host
architecture. Do not label an archive “universal” until the build produces both
`arm64` and `x86_64` slices and `lipo -archs` verifies them. A universal release
requires building both slices, combining the executable, packaging the final
bundle, and only then performing Developer ID signing and notarization.

If separate architecture downloads are published instead, the GitHub asset
names, checksums, and Homebrew cask must select the correct archive explicitly.

## Release checklist

Today, for an ad-hoc release:

- [ ] `package.json` has the intended version. The app takes its version from
      there when it is built.
- [ ] `CHANGELOG.md` has a section for that version.
- [ ] The pictures in `docs/images` match the app.
      `node scripts/capture-menu-bar-preview.mjs` draws the five of the app;
      `league-cards.png` and `web-dashboard.png` are not among them and are
      replaced by hand.
- [ ] CI, the macOS app workflow and the macOS package proof pass on the commit
      to be tagged.
- [ ] After the workflow finishes: the zip downloaded from the GitHub release,
      not the local build, launches, and an installed older copy offers the
      update.
- [ ] Release notes describe user-visible changes and known limitations.

Once Developer ID signing is in place, also:

- [ ] The application is built for every architecture named in the asset.
- [ ] Developer ID signing uses hardened runtime and a secure timestamp.
- [ ] `codesign`, `stapler`, and `spctl` validations pass.
- [ ] The final ZIP contains the stapled app and has a published SHA-256.
- [ ] Only after the GitHub asset is final is the Homebrew cask checksum updated.

## Homebrew cask

Start with a project-owned tap while releases are young. Write the cask from the
official [Homebrew Cask Cookbook](https://docs.brew.sh/Cask-Cookbook); do not
copy another project's unlicensed tap file.

The cask should have:

- a versioned GitHub Release URL;
- the exact SHA-256 of the final notarized ZIP;
- `depends_on macos: :sonoma`, matching the application's macOS 14 minimum;
- `app "AI Usage Dashboard Menu Bar.app"`;
- a conservative `zap` list containing only this application's preferences and
  support paths.

Test from a clean tap:

```bash
brew audit --cask --strict ai-usage-dashboard
brew install --cask your-org/tap/ai-usage-dashboard
open -a "AI Usage Dashboard Menu Bar"
```

Homebrew publication is complete only when a fresh install downloads the exact
notarized asset, its checksum matches, the application launches, and uninstall
does not remove unrelated user data.

## CodexBar research boundary

The release ordering above was informed by CodexBar's MIT-licensed
[`sign-and-notarize.sh`](https://github.com/steipete/CodexBar/blob/cc8da27cec92029a6435bfee4a703a719290234e/Scripts/sign-and-notarize.sh)
and
[`RELEASING.md`](https://github.com/steipete/CodexBar/blob/cc8da27cec92029a6435bfee4a703a719290234e/docs/RELEASING.md),
then reduced to this project's bundle: one app with one embedded widget
extension. No signing identity,
credential, Sparkle key, provider helper, or CodexBar release script is copied.
See [Attribution and provenance](attribution.md#codexbar-implementation-review).
