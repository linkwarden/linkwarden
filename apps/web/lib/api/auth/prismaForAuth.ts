import { prisma } from "@linkwarden/prisma";

// Better Auth passes ids as strings and expects a boolean emailVerified, while
// Linkwarden's users have integer ids and an emailVerified date. This client
// converts between the two, and is only handed to Better Auth's adapter.

const toUserId = (value: unknown) =>
  typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;

function convertFilter(filter: unknown): unknown {
  if (Array.isArray(filter)) return filter.map(toUserId);

  if (filter && typeof filter === "object" && !(filter instanceof Date))
    return Object.fromEntries(
      Object.entries(filter).map(([operator, value]) => [
        operator,
        convertFilter(value),
      ])
    );

  return toUserId(filter);
}

function convertUserIdField(input: unknown, field: string): unknown {
  if (Array.isArray(input))
    return input.map((item) => convertUserIdField(item, field));

  if (!input || typeof input !== "object" || input instanceof Date)
    return input;

  return Object.fromEntries(
    Object.entries(input).map(([key, value]) => {
      if (key === field) return [key, convertFilter(value)];
      if (key === "AND" || key === "OR" || key === "NOT")
        return [key, convertUserIdField(value, field)];
      return [key, value];
    })
  );
}

function convertEmailVerified(data: unknown) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return data;

  const { emailVerified } = data as { emailVerified?: unknown };

  if (typeof emailVerified !== "boolean") return data;

  return { ...data, emailVerified: emailVerified ? new Date() : null };
}

// Prisma ignores case with ILIKE, where _ and % match any character
const escapeLikePattern = (value: string) => value.replace(/[\\%_]/g, "\\$&");

// NextAuth matched emails exactly and stored the provider's casing, so an SSO
// user from before can have a mixed-case email that Better Auth's lowercased
// lookup would miss
function matchEmailIgnoringCase(where: unknown) {
  if (!where || typeof where !== "object") return where;

  const { email } = where as { email?: unknown };
  const equals = (email as { equals?: unknown } | null)?.equals;

  if (
    email &&
    typeof email === "object" &&
    typeof equals === "string" &&
    !("mode" in email)
  )
    return {
      ...where,
      email: {
        ...email,
        equals: escapeLikePattern(equals),
        mode: "insensitive",
      },
    };

  return where;
}

type Args = Record<string, unknown>;

export const prismaForAuth = prisma.$extends({
  query: {
    user: {
      async $allOperations({ operation, args, query }) {
        const next: Args = { ...(args as Args) };

        if ("where" in next) next.where = convertUserIdField(next.where, "id");

        if (operation === "findFirst" || operation === "findMany")
          next.where = matchEmailIgnoringCase(next.where);

        if ("data" in next) next.data = convertEmailVerified(next.data);

        return query(next as typeof args);
      },
    },
    account: {
      async $allOperations({ args, query }) {
        const next: Args = { ...(args as Args) };

        if ("where" in next)
          next.where = convertUserIdField(next.where, "userId");
        if ("data" in next) next.data = convertUserIdField(next.data, "userId");

        return query(next as typeof args);
      },
    },
    session: {
      async $allOperations({ args, query }) {
        const next: Args = { ...(args as Args) };

        if ("where" in next)
          next.where = convertUserIdField(next.where, "userId");
        if ("data" in next) next.data = convertUserIdField(next.data, "userId");

        return query(next as typeof args);
      },
    },
  },
});
