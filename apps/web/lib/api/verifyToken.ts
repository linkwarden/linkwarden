import { NextApiRequest } from "next";
import getTokenFromRequest, { AuthToken } from "./getTokenFromRequest";
import isTokenRevoked from "./isTokenRevoked";

type Props = {
  req: Pick<NextApiRequest, "headers" | "cookies">;
};

export default async function verifyToken({
  req,
}: Props): Promise<AuthToken | string> {
  const token = await getTokenFromRequest(req);
  const userId = token?.id;

  if (!userId) {
    return "You must be logged in.";
  }

  if (token.exp < Date.now() / 1000) {
    return "Your session has expired, please log in again.";
  }

  if (token.source === "legacy" && (await isTokenRevoked(token))) {
    return "Your session has expired, please log in again.";
  }

  return token;
}
