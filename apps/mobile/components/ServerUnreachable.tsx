import { Button } from "@/components/ui/Button";
import useAuthStore from "@/store/auth";
import { ScrollView, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

export default function ServerUnreachable({
  onRetry,
}: {
  onRetry: () => void;
}) {
  const { auth, signOut } = useAuthStore();

  return (
    <SafeAreaView className="bg-base-100 flex-1">
      <ScrollView contentContainerClassName="grow items-center justify-center gap-4 px-8 py-4">
        <Text className="text-base-content text-2xl font-semibold text-center">
          Can't Reach the Server
        </Text>
        <Text className="text-neutral text-base text-center">
          <Text className="font-bold">
            {auth.instance?.replace(/^https?:\/\//, "")}
          </Text>{" "}
          isn't responding. Check your connection and try again, or sign out to
          use a different server.
        </Text>
        <View className="w-full max-w-sm gap-3 mt-4">
          <Button
            variant="accent"
            size="lg"
            accessibilityRole="button"
            accessibilityLabel="Try Again"
            onPress={onRetry}
          >
            <Text className="text-white text-lg">Try Again</Text>
          </Button>
          <Button
            variant="outline"
            size="lg"
            accessibilityRole="button"
            accessibilityLabel="Sign Out"
            onPress={() => signOut()}
          >
            <Text className="text-base-content text-lg">Sign Out</Text>
          </Button>
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}
