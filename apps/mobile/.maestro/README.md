# Mobile e2e tests

End-to-end tests for the mobile app use [Maestro](https://docs.maestro.dev). Each top-level `.yaml` file in this folder is a flow, and `subflows/` holds steps shared between flows. The same flows run on iOS and Android.

## Setup

1. Install Maestro (it needs Java 17 or newer):

   ```bash
   brew tap mobile-dev-inc/tap
   brew install mobile-dev-inc/tap/maestro
   ```

2. Start a Linkwarden server on this machine at port 3000. The flows sign in as `user1` / `11111111`, the first user created by `packages/prisma/seed.js`. The iOS simulator reaches the server at `http://localhost:3000` and the Android emulator at `http://10.0.2.2:3000`. To use another server or account, pass the variables listed under Running.

3. Install a Release build of the app on a booted simulator or emulator, as described below. Release builds have the JS bundle embedded, so they run without Metro.

### iOS

```bash
cd apps/mobile/ios
xcodebuild -workspace Linkwarden.xcworkspace -scheme Linkwarden -configuration Release -sdk iphonesimulator -derivedDataPath build/e2e build
xcrun simctl install booted build/e2e/Build/Products/Release-iphonesimulator/Linkwarden.app
```

If Xcode is set to a custom build location (Settings > Locations), the `.app` ends up there instead.

### Android

Gradle needs Java 17, for example `export JAVA_HOME=/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home`.

```bash
cd apps/mobile/android
./gradlew app:createBundleReleaseJsAndAssets --rerun app:assembleRelease -PreactNativeArchitectures=arm64-v8a
adb install -r app/build/outputs/apk/release/app-release.apk
```

`--rerun` rebuilds the JS bundle every time. Gradle doesn't notice dependency changes in `node_modules` on its own and would keep packaging the old bundle.

### Development builds

To skip the Release build, install a development build (`yarn ios`, or `./gradlew app:installDebug` on Android), keep Metro running with `yarn workspace @linkwarden/mobile start` and pass `METRO_URL`: `http://localhost:8081` on iOS, `http://10.0.2.2:8081` on the Android emulator. The flows open the app through the dev launcher and turn off the dev menu's auto-launch and floating button.

## Running

```bash
yarn workspace @linkwarden/mobile e2e
```

If more than one simulator or emulator is running, pick one with `--device`, for example `maestro --device emulator-5554 test .maestro` from `apps/mobile` (`adb devices` and `xcrun simctl list devices booted` list the ids). Open `maestro studio` to inspect the screen and try selectors.

On the iPhone Duo simulator, run the flows with the device folded. Maestro 2.12 still measures the cover display while the Duo is unfolded, so its taps land in the wrong place there.

Every flow starts from a fresh install: the app's data, and on iOS the simulator's keychain, are cleared on launch. `login-and-save-link` adds a link named `Maestro <timestamp>` to the test account on each run.

| Variable        | Default                                                         | Purpose                                   |
| --------------- | --------------------------------------------------------------- | ----------------------------------------- |
| `E2E_BASE_URL`  | `http://localhost:3000` (iOS), `http://10.0.2.2:3000` (Android) | Linkwarden server to sign in to           |
| `TEST_USERNAME` | `user1`                                                         | Account to sign in with                   |
| `TEST_PASSWORD` | `11111111`                                                      | Password for that account                 |
| `METRO_URL`     | unset                                                           | Load the bundle from Metro in a dev build |

Pass them with `-e`, for example `yarn workspace @linkwarden/mobile e2e -e TEST_USERNAME=me -e TEST_PASSWORD=secret`. Don't set defaults in a flow's `env:` block: those take precedence over `-e`.

`share-from-browser` only does something on Android. It shares two `example.com` pages from Chrome's menu to the app, first after `killApp` (which kills the app the way Android does in the background, keeping its task) and then after `stopApp`, and adds both links to the test account. It then kills and reopens the app and checks through the API that the second link, which started the app, wasn't saved again. Chrome has to be installed and past its first-run screens.

`reader-menu` only checks something on the iPhone Duo, where the reader's buttons move into the side bar and its menu becomes a native "More" menu. It picks Delete from that menu, cancels, and checks that the reopened menu has no checkmark next to Delete. On other devices it opens the link and stops. It adds a link named `Maestro menu <timestamp>` to the test account and deletes it at the end.

`close-sheet` opens the Edit Link sheet, which reaches the top of the screen, closes it with its close button, and checks that the link list takes a long press again. On the iPhone Duo's cover display, a close button left under the status area along the right edge opens Control Center instead. The flow adds a link named `Maestro sheet <timestamp>` and deletes it at the end.

`hide-keyboard` first checks that the Self-hosted Server sheet has no "Hide keyboard" button. Then it types a description in the Edit Link sheet, hides the keyboard, and checks that Save works. On iPhone it uses the app's "Hide keyboard" button. On Android it checks that the app doesn't add one, since the system has its own, and goes back instead. The flow adds a link named `Maestro keyboard <timestamp>` and deletes it at the end. The emulator only shows its keyboard after `adb shell settings put secure show_ime_with_hard_keyboard 1`.

`full-height-sheet` opens the Delete Account sheet and taps near the top of the screen, which would close a sheet that is only as tall as its content. It never submits the form.

## Email verification flows

The flows in `email/` need a server with email enabled, so they aren't part of the default run. From the repo root, start the web e2e mail sink with an HTTP port, which the flows read the emailed codes from:

```bash
node apps/web/e2e/support/mail-sink.mjs 2525 /tmp/linkwarden-mail 2526
```

Point the server's `EMAIL_SERVER` at `smtp://127.0.0.1:2525` (with `EMAIL_FROM` and `NEXT_PUBLIC_EMAIL_PROVIDER=true` set), then run from `apps/mobile`:

```bash
maestro test .maestro/email --exclude-tags older-server -e E2E_BASE_URL=http://localhost:3000 -e MAIL_SINK_URL=http://127.0.0.1:2526
```

`older-server-link.yaml` checks that the app still finishes sign-up on servers from before email codes (v2.16 and older), which email a link instead. Run it on its own against such a server with `--include-tags older-server`.

Each run creates new accounts with `@lab.test` addresses. These flows have only been run on iOS so far.

## Rate limit flow

`rate-limit/login-too-many-attempts.yaml` checks that the app shows the server's wait message after too many sign-in attempts. Servers only limit them in production, so build and start one with `yarn web:build` and `yarn web:start` from the repo root, without `DISABLE_AUTH_RATE_LIMIT`, then run from `apps/mobile`:

```bash
maestro test .maestro/rate-limit
```

## Writing flows

- Prefer `id:` selectors backed by a `testID` prop over visible text, so copy changes don't break flows. Icon-only buttons should get an `accessibilityLabel` instead, which screen readers use too.
- When a step needs a different selector per platform, wrap each version in `runFlow` with `when: platform: iOS` or `when: platform: Android`. In scripts, `maestro.platform` is `"ios"` or `"android"`.
- zeego menu triggers render inside a native button that hides the trigger's own label and `testID` on iOS, so put the `testID` on a `View` around `DropdownMenu.Root` (see `server-picker` in `app/index.tsx`).
- Native tab bars don't expose a tab's `testID` to Maestro (iOS 26 and later drop it, and Android keeps it in a view tag). Match the tab's label instead: inside `text: "Tab Bar|Toolbar"` on iOS, and with `id: ".*navigation_bar_item_.*_label_view"` on Android. iPhone Duo moves the tabs into a bar along the side of the screen, which Maestro sees as one of several elements named `Toolbar`, so also ask for the one that has the tabs with `containsDescendants` (see `login-and-save-link.yaml`).
- Action sheets slide up after the keyboard opens, and Maestro can tap where a field used to be. Close each field with `pressKey: Enter` and `waitForAnimationToEnd` before the next tap.
- A link row is one accessibility element whose text is `<name>, <host>, <collection>, <date>` on both platforms, so match it with a regex such as `"${output.linkName},.*"`.
