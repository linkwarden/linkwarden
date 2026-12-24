import { useRouter } from "expo-router";
import { NativeTabs } from "expo-router/unstable-native-tabs";
import React, { useEffect, useState } from "react";
import { ActivityIndicator, Platform, View } from "react-native";
import Feather from "@expo/vector-icons/Feather";
import { useColorScheme } from "nativewind";
import { rawTheme, ThemeName } from "@/lib/colors";
import useAuthStore from "@/store/auth";
import { useUser } from "@linkwarden/router/user";
import { useConfig } from "@linkwarden/router/config";
import { shouldRouteToSubscribe } from "@/lib/subscription";
import { getStartupState } from "@/lib/startup";
import { queryClient } from "@/lib/queryClient";
import ServerUnreachable from "@/components/ServerUnreachable";

const STARTUP_TIMEOUT_MS = 10_000;

const isRejectedSession = (error: unknown) =>
  (error as any)?.status === 401 || (error as any)?.status === 403;

let recoveringSession: string | null = null;

export default function TabLayout() {
  const { colorScheme } = useColorScheme();
  const router = useRouter();
  const { auth } = useAuthStore();
  const user = useUser(auth);
  const config = useConfig(auth);
  const [timedOut, setTimedOut] = useState(false);
  const routeToSubscribe = shouldRouteToSubscribe(user.data, config.data);
  const shouldRecover =
    auth.status === "authenticated" && isRejectedSession(user.error);
  const startup =
    auth.status === "authenticated"
      ? getStartupState({ config, user, timedOut })
      : "ready";

  // fetch has no timeout, so a server that never answers would keep the spinner up forever
  useEffect(() => {
    if (startup !== "loading") return;

    const timer = setTimeout(() => setTimedOut(true), STARTUP_TIMEOUT_MS);

    return () => clearTimeout(timer);
  }, [startup]);

  const retry = () => {
    setTimedOut(false);
    queryClient.resetQueries({ queryKey: ["user"] });
    queryClient.resetQueries({ queryKey: ["config"] });
  };

  useEffect(() => {
    if (routeToSubscribe) router.replace("/subscribe");
  }, [routeToSubscribe, router]);

  useEffect(() => {
    if (!shouldRecover || !auth.session || recoveringSession === auth.session)
      return;

    recoveringSession = auth.session;
    router.replace({
      pathname: "/",
      params: {
        serverRecovery: "true",
      },
    });
  }, [auth.session, router, shouldRecover]);

  if (startup === "unreachable" && !shouldRecover)
    return <ServerUnreachable onRetry={retry} />;

  if (
    auth.status === "authenticated" &&
    (startup === "loading" || routeToSubscribe || shouldRecover)
  ) {
    return (
      <View className="flex-1 items-center justify-center bg-base-100">
        <ActivityIndicator
          size="large"
          color={rawTheme[colorScheme as ThemeName]["base-content"]}
        />
      </View>
    );
  }

  return (
    <NativeTabs
      labelVisibilityMode="labeled"
      tintColor={rawTheme[colorScheme as ThemeName].primary}
      backgroundColor={
        Platform.OS === "android"
          ? rawTheme[colorScheme as ThemeName]["base-200"]
          : undefined
      }
      indicatorColor={rawTheme[colorScheme as ThemeName]["neutral-content"]}
      minimizeBehavior="onScrollDown"
    >
      <NativeTabs.Trigger name="dashboard">
        <NativeTabs.Trigger.Label>Dashboard</NativeTabs.Trigger.Label>
        <NativeTabs.Trigger.Icon
          renderingMode="template"
          src={<NativeTabs.Trigger.VectorIcon family={Feather} name="home" />}
        />
      </NativeTabs.Trigger>

      <NativeTabs.Trigger name="links">
        <NativeTabs.Trigger.Label>Links</NativeTabs.Trigger.Label>
        <NativeTabs.Trigger.Icon
          renderingMode="template"
          src={<NativeTabs.Trigger.VectorIcon family={Feather} name="link" />}
        />
      </NativeTabs.Trigger>

      <NativeTabs.Trigger name="collections">
        <NativeTabs.Trigger.Label>Collections</NativeTabs.Trigger.Label>
        <NativeTabs.Trigger.Icon
          renderingMode="template"
          src={<NativeTabs.Trigger.VectorIcon family={Feather} name="folder" />}
        />
      </NativeTabs.Trigger>

      <NativeTabs.Trigger name="tags">
        <NativeTabs.Trigger.Label>Tags</NativeTabs.Trigger.Label>
        <NativeTabs.Trigger.Icon
          renderingMode="template"
          src={<NativeTabs.Trigger.VectorIcon family={Feather} name="hash" />}
        />
      </NativeTabs.Trigger>

      <NativeTabs.Trigger name="settings">
        <NativeTabs.Trigger.Label>Settings</NativeTabs.Trigger.Label>
        <NativeTabs.Trigger.Icon
          renderingMode="template"
          src={
            <NativeTabs.Trigger.VectorIcon family={Feather} name="settings" />
          }
        />
      </NativeTabs.Trigger>
    </NativeTabs>
  );
}
