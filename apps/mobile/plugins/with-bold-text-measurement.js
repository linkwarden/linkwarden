const {
  withDangerousMod,
  withMainApplication,
} = require("@expo/config-plugins");
const {
  mergeContents,
} = require("@expo/config-plugins/build/utils/generateCode");
const fs = require("fs");
const path = require("path");

// With Android's "Bold text" on, React Native 0.86 measures text at normal weight
// but draws it bold, which cuts off its end. Remove this with the upgrade to Expo
// SDK 58, since React Native 0.87 fixes it (react/react-native#57118).
const systemFontTextPackage = (androidPackage) => `package ${androidPackage}

import android.os.Build
import android.text.Spanned
import android.text.style.TypefaceSpan
import com.facebook.react.ReactPackage
import com.facebook.react.ViewManagerOnDemandReactPackage
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.uimanager.ViewManager
import com.facebook.react.views.text.ReactTextView
import com.facebook.react.views.text.ReactTextViewManager

class SystemFontTextPackage : ReactPackage, ViewManagerOnDemandReactPackage {
  override fun createViewManagers(
      reactContext: ReactApplicationContext
  ): List<ViewManager<in Nothing, in Nothing>> = emptyList()

  override fun getViewManagerNames(reactContext: ReactApplicationContext): Collection<String> =
      listOf(ReactTextViewManager.REACT_CLASS)

  override fun createViewManager(
      reactContext: ReactApplicationContext,
      viewManagerName: String,
  ): ViewManager<in Nothing, in Nothing>? {
    if (
        Build.VERSION.SDK_INT < Build.VERSION_CODES.S ||
            viewManagerName != ReactTextViewManager.REACT_CLASS
    ) {
      return null
    }

    val systemFont = ReactTextView(reactContext).paint.typeface ?: return null

    return ReactTextViewManager { text ->
      // The highest priority applies it first, so the text's own weight and family still win
      text.setSpan(
          TypefaceSpan(systemFont),
          0,
          text.length,
          Spanned.SPAN_INCLUSIVE_INCLUSIVE or Spanned.SPAN_PRIORITY,
      )
    }
  }
}
`;

function addSystemFontTextPackage(mainApplication) {
  return mergeContents({
    src: mainApplication,
    // React Native uses the first package that has a view, so it goes before its own
    newSrc: "          add(0, SystemFontTextPackage())",
    tag: "linkwarden-bold-text-measurement",
    anchor: /PackageList\(this\)\.packages\.apply \{/,
    offset: 1,
    comment: "          //",
  }).contents;
}

module.exports = function withBoldTextMeasurement(config) {
  config = withDangerousMod(config, [
    "android",
    async (c) => {
      const androidPackage = c.android.package;
      const packageDir = path.join(
        c.modRequest.platformProjectRoot,
        "app/src/main/java",
        ...androidPackage.split(".")
      );
      fs.mkdirSync(packageDir, { recursive: true });
      fs.writeFileSync(
        path.join(packageDir, "SystemFontTextPackage.kt"),
        systemFontTextPackage(androidPackage)
      );
      return c;
    },
  ]);

  return withMainApplication(config, (c) => {
    c.modResults.contents = addSystemFontTextPackage(c.modResults.contents);
    return c;
  });
};

module.exports.addSystemFontTextPackage = addSystemFontTextPackage;
