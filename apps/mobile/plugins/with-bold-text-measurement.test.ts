import { describe, expect, it } from "vitest";
import { addSystemFontTextPackage } from "./with-bold-text-measurement";

// reactHost as Expo SDK 57's prebuild writes it
const mainApplication = `class MainApplication : Application(), ReactApplication {

  override val reactHost: ReactHost by lazy {
    ExpoReactHostFactory.getDefaultReactHost(
      context = applicationContext,
      packageList =
        PackageList(this).packages.apply {
          // Packages that cannot be autolinked yet can be added manually here, for example:
          // add(MyReactNativePackage())
        }
    )
  }
}
`;

const addedPackages = (src: string) =>
  src
    .split("PackageList(this).packages.apply {\n")[1]
    .split("\n        }\n")[0]
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"));

describe("measuring text with the font it's drawn in", () => {
  it("adds the package ahead of React Native's own", () => {
    expect(addedPackages(addSystemFontTextPackage(mainApplication))).toEqual([
      "          add(0, SystemFontTextPackage())",
    ]);
  });

  it("adds it once when prebuild runs again", () => {
    const once = addSystemFontTextPackage(mainApplication);
    expect(addSystemFontTextPackage(once)).toBe(once);
  });

  it("fails instead of skipping it when MainApplication changes", () => {
    expect(() =>
      addSystemFontTextPackage(
        mainApplication.replace(".packages.apply {", ".packages.also {")
      )
    ).toThrow(/Failed to match/);
  });
});
