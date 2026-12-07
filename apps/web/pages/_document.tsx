import { Html, Head, Main, NextScript, DocumentProps } from "next/document";
import { getLocaleDirection } from "@/lib/client/direction";

export default function Document(props: DocumentProps) {
  // The active language comes from the user's settings or the browser,
  // through next-i18next, not from the URL
  const locale: string =
    props.__NEXT_DATA__.props?.pageProps?._nextI18Next?.initialLocale || "en";

  return (
    <Html lang={locale} dir={getLocaleDirection(locale)} data-theme="dark">
      <Head />
      <body>
        <Main />
        <NextScript />
      </body>
    </Html>
  );
}
