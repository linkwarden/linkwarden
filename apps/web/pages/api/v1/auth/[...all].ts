import { toNodeHandler } from "better-auth/node";
import type { NextApiRequest, NextApiResponse } from "next";
import { auth } from "@/lib/api/auth";
import { AUTH_BASE_PATH } from "@/lib/api/auth/config";
import { NEXTAUTH_CREDENTIALS_PATH } from "@/lib/api/auth/plugins/nextAuthCompat";

const handler = toNodeHandler(auth.handler);

// NextAuth's credentials and invite link callbacks share their path with
// Better Auth's OAuth callback (/callback/:provider), so they're sent on to
// the endpoints that handle them now
const legacyPaths: Record<string, string> = {
  [`${AUTH_BASE_PATH}/callback/credentials`]: `${AUTH_BASE_PATH}${NEXTAUTH_CREDENTIALS_PATH}`,
  [`${AUTH_BASE_PATH}/callback/invite`]: `${AUTH_BASE_PATH}/invite/accept`,
};

// Proxy chains that add to X-Forwarded-Proto instead of replacing it send a
// list ("https, https"), which Better Auth can't build the request's URL from
function keepFirstForwardedProto(req: NextApiRequest) {
  const header = req.headers["x-forwarded-proto"];

  if (header === undefined) return;

  const proto = (Array.isArray(header) ? header[0] : header)
    .split(",")[0]
    .trim()
    .toLowerCase();

  if (proto === "http" || proto === "https")
    req.headers["x-forwarded-proto"] = proto;
  else delete req.headers["x-forwarded-proto"];
}

export default function authHandler(req: NextApiRequest, res: NextApiResponse) {
  keepFirstForwardedProto(req);

  const url = req.url ?? "";
  const queryStart = url.indexOf("?");
  const path = queryStart === -1 ? url : url.slice(0, queryStart);
  const target = legacyPaths[path];

  if (target)
    req.url = target + (queryStart === -1 ? "" : url.slice(queryStart));

  return handler(req, res);
}

// Better Auth reads the request body itself
export const config = {
  api: {
    bodyParser: false,
  },
};
