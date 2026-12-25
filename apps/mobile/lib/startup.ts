import type { UseQueryResult } from "@tanstack/react-query";

type Query = Pick<UseQueryResult, "data" | "isFetched" | "isPlaceholderData">;

const hasData = (query: Query) =>
  query.data !== undefined && !query.isPlaceholderData;

export const getStartupState = ({
  config,
  user,
  timedOut,
}: {
  config: Query;
  user: Query;
  timedOut: boolean;
}): "loading" | "unreachable" | "ready" => {
  if (hasData(config)) return "ready";

  // Not isLoading: the tabs ask for a failed config again, which would bring the spinner back
  const isWaiting = !config.isFetched || !user.isFetched;
  if (isWaiting && !timedOut) return "loading";

  return hasData(user) ? "ready" : "unreachable";
};
