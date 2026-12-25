import { createHash } from "crypto";
import type { AppleOptions } from "better-auth";
import { validateAuthorizationCode } from "better-auth/oauth2";
import type { GenericOAuthConfig } from "better-auth/plugins/generic-oauth";
import { decodeJwt } from "jose";
import * as process from "process";
import { getAppleClientId, getAppleClientSecret } from "./apple";
import { ssoEmailVerified } from "./ssoEmailVerified";

type Tokens = { accessToken?: string; idToken?: string };

type RawProfile = Record<string, any>;

// What NextAuth's provider profile() returned for each provider
type LinkwardenProfile = {
  id: string | number;
  name?: string | null;
  email?: string | null;
  image?: string | null;
  username?: string | null;
};

type ProviderDefinition = {
  // An OIDC discovery document, which also lets Better Auth verify ID tokens
  discoveryUrl?: string;
  authorizationUrl?: string;
  tokenUrl?: string;
  userInfoUrl?: string;
  scopes?: string[];
  authorizationUrlParams?: Record<string, string>;
  // Matches the checks NextAuth used for the provider
  pkce?: boolean;
  // How NextAuth sent the client secret to the token endpoint
  authentication?: "basic" | "post";
  tokenHeaders?: Record<string, string>;
  // Replaces Better Auth's token request
  getToken?: GenericOAuthConfig["getToken"];
  // Fetches the raw profile; defaults to the ID token's claims or the userinfo endpoint
  getProfile?: (tokens: Tokens) => Promise<RawProfile | null>;
  profile: (profile: RawProfile) => LinkwardenProfile;
};

export type BetterAuthProvider =
  | { kind: "generic"; config: GenericOAuthConfig }
  | { kind: "apple"; config: AppleOptions };

export type AuthProviderEntry = {
  // Stored in Account.provider and part of the OAuth callback URL
  // (/api/v1/auth/callback/<id>), so it must never change for an existing provider
  id: string;
  defaultName: string;
  // enabled when any of these env vars is "true"
  flagEnvs: string[];
  customNameEnv: string;
  build: () => BetterAuthProvider;
};

export function isAuthProviderEnabled(entry: AuthProviderEntry) {
  return entry.flagEnvs.some((flag) => process.env[flag] === "true");
}

export function getAuthProviderButtonName(entry: AuthProviderEntry) {
  return process.env[entry.customNameEnv] ?? entry.defaultName;
}

// Better Auth won't start when a provider has no client secret, which would
// take every sign-in down, and a provider can't work without a client ID
// either. Such a provider is left out (its button then says the sign-in
// couldn't start) and the server log says why.
export function buildEnabledAuthProviders() {
  return authProviders.filter(isAuthProviderEnabled).flatMap((entry) => {
    try {
      const provider = entry.build();

      if (provider.kind === "apple")
        // Signs it now, so missing Apple keys show up here
        void provider.config.clientSecret;
      else if (!provider.config.clientId)
        throw new Error("its client ID isn't set.");
      else if (!provider.config.clientSecret)
        throw new Error("its client secret isn't set.");

      return [provider];
    } catch (error) {
      console.error(
        `Sign-in with ${getAuthProviderButtonName(entry)} is turned off: ${
          error instanceof Error ? error.message : error
        }`
      );

      return [];
    }
  });
}

// Better Auth turns away logins without an email, which some providers never
// send. Those get an address under a reserved domain that is never stored
// (see the user create hook in lib/api/auth), so they sign in like before.
const PLACEHOLDER_EMAIL_DOMAIN = "sso.linkwarden.invalid";

export function isPlaceholderEmail(email: unknown) {
  return (
    typeof email === "string" &&
    email.toLowerCase().endsWith(`@${PLACEHOLDER_EMAIL_DOMAIN}`)
  );
}

function placeholderEmail(providerId: string, accountId: string) {
  const hash = createHash("sha256")
    .update(`${providerId}:${accountId}`)
    .digest("hex")
    .slice(0, 32);

  return `${hash}@${PLACEHOLDER_EMAIL_DOMAIN}`;
}

const newSsoUsersDisabled = () => process.env.DISABLE_NEW_SSO_USERS === "true";

async function getJson(url: string, init?: RequestInit) {
  const response = await fetch(url, init);

  if (!response.ok) return null;

  return (await response.json()) as RawProfile;
}

// openid-client, which NextAuth used, took an issuer's own address as well
// and added the rest of the discovery document's path
export function discoveryDocumentUrl(url: string | undefined) {
  if (!url) return url;

  try {
    const parsed = new URL(url);

    if (!parsed.pathname.includes("/.well-known/"))
      parsed.pathname = `${parsed.pathname.replace(
        /\/$/,
        ""
      )}/.well-known/openid-configuration`;

    return parsed.toString();
  } catch {
    return url;
  }
}

const discoveryDocuments = new Map<string, Promise<RawProfile>>();

// Kept after the first success, with the time limit Better Auth gives its own
// lookups after startup
function getDiscoveryDocument(url: string) {
  let document = discoveryDocuments.get(url);

  if (!document) {
    document = getJson(url, { signal: AbortSignal.timeout(10_000) }).then(
      (json) => {
        if (typeof json?.token_endpoint !== "string")
          throw new Error(`${url} names no token endpoint.`);

        return json;
      }
    );
    document.catch(() => discoveryDocuments.delete(url));
    discoveryDocuments.set(url, document);
  }

  return document;
}

// Better Auth sends the client secret as Basic auth unless told otherwise,
// while openid-client (NextAuth) put it in the request body when that was the
// only way the provider's discovery document listed
function tokenRequestFromDiscovery(
  discoveryUrl: string,
  clientId: string | undefined,
  clientSecret: string | undefined
): GenericOAuthConfig["getToken"] {
  return async ({ code, codeVerifier, redirectURI }) => {
    const discovery = await getDiscoveryDocument(discoveryUrl);
    const methods = discovery.token_endpoint_auth_methods_supported;
    const bodyOnly =
      Array.isArray(methods) &&
      !methods.includes("client_secret_basic") &&
      methods.includes("client_secret_post");

    return validateAuthorizationCode({
      code,
      codeVerifier,
      redirectURI,
      options: { clientId, clientSecret },
      tokenEndpoint: discovery.token_endpoint,
      authentication: bodyOnly ? "post" : "basic",
    });
  };
}

const bearer = (tokens: Tokens) => ({
  Authorization: `Bearer ${tokens.accessToken}`,
});

const idTokenClaims = async (tokens: Tokens) =>
  tokens.idToken ? (decodeJwt(tokens.idToken) as RawProfile) : null;

function generic(
  id: string,
  name: string,
  clientId: string | undefined,
  clientSecret: string | undefined,
  definition: ProviderDefinition
): BetterAuthProvider {
  const toProfile = (raw: RawProfile) => definition.profile(raw);

  return {
    kind: "generic",
    config: {
      providerId: id,
      name,
      clientId: clientId as string,
      clientSecret,
      discoveryUrl: definition.discoveryUrl,
      authorizationUrl: definition.authorizationUrl,
      tokenUrl: definition.tokenUrl,
      userInfoUrl: definition.userInfoUrl,
      scopes: definition.scopes,
      authorizationUrlParams: definition.authorizationUrlParams,
      pkce: definition.pkce ?? false,
      authentication: definition.authentication ?? "basic",
      authorizationHeaders: definition.tokenHeaders,
      getToken: definition.getToken,
      // NextAuth didn't bind a nonce to ID tokens, and not every provider returns one
      disableIdTokenNonceBinding: true,
      disableSignUp: newSsoUsersDisabled(),
      getUserInfo: definition.getProfile
        ? async (tokens) =>
            (await definition.getProfile!(tokens)) as Awaited<
              ReturnType<NonNullable<GenericOAuthConfig["getUserInfo"]>>
            >
        : undefined,
      accountSubject: ({ profile }) => String(toProfile(profile).id),
      mapProfileToUser: (raw) => mapProfileToUser(id, toProfile(raw), raw),
    },
  };
}

export function mapProfileToUser(
  providerId: string,
  profile: LinkwardenProfile,
  raw: RawProfile
) {
  const email = profile.email || undefined;

  return {
    name: profile.name ?? "",
    email: email ?? placeholderEmail(providerId, String(profile.id)),
    // Only the OIDC email_verified claim counts, see ssoEmailVerified
    emailVerified: !!email && ssoEmailVerified(raw),
    image: profile.image ?? undefined,
    ...(profile.username ? { username: profile.username } : {}),
  };
}

const oidcUserProfile = (profile: RawProfile): LinkwardenProfile => ({
  id: profile.sub,
  username: profile.preferred_username,
  name: profile.name || "",
  email: profile.email,
  image: profile.picture,
});

function genericOidc(opts: {
  id: string;
  name: string;
  envPrefix: string;
  scope?: string;
}) {
  const clientId = process.env[`${opts.envPrefix}_CLIENT_ID`];
  const clientSecret = process.env[`${opts.envPrefix}_CLIENT_SECRET`];
  const discoveryUrl = discoveryDocumentUrl(
    process.env[`${opts.envPrefix}_WELLKNOWN_URL`]
  );

  return generic(opts.id, opts.name, clientId, clientSecret, {
    discoveryUrl,
    // These can point at any provider, so the secret goes the way its discovery document asks
    getToken: discoveryUrl
      ? tokenRequestFromDiscovery(discoveryUrl, clientId, clientSecret)
      : undefined,
    scopes: (opts.scope ?? "openid email profile").split(" "),
    pkce: true,
    getProfile: idTokenClaims,
    profile: (profile) => ({
      id: profile.sub,
      name: profile.name,
      email: profile.email,
      username: profile.preferred_username,
    }),
  });
}

const wellKnown = (issuer: string | undefined) =>
  `${issuer}/.well-known/openid-configuration`;

export const authProviders: AuthProviderEntry[] = [
  {
    id: "42-school",
    defaultName: "42 School",
    flagEnvs: ["NEXT_PUBLIC_FORTYTWO_ENABLED"],
    customNameEnv: "FORTYTWO_CUSTOM_NAME",
    build: () =>
      generic(
        "42-school",
        "42 School",
        process.env.FORTYTWO_CLIENT_ID || process.env.FORTY_TWO_CLIENT_ID,
        process.env.FORTYTWO_CLIENT_SECRET ||
          process.env.FORTY_TWO_CLIENT_SECRET,
        {
          authorizationUrl: "https://api.intra.42.fr/oauth/authorize",
          tokenUrl: "https://api.intra.42.fr/oauth/token",
          userInfoUrl: "https://api.intra.42.fr/v2/me",
          scopes: ["public"],
          profile: (profile) => ({
            id: profile.id.toString(),
            name: profile.usual_full_name,
            email: profile.email,
            image: profile.image_url,
            username: profile.id.toString(),
          }),
        }
      ),
  },
  {
    id: "apple",
    defaultName: "Apple",
    flagEnvs: ["NEXT_PUBLIC_APPLE_ENABLED"],
    customNameEnv: "APPLE_CUSTOM_NAME",
    build: () => ({
      kind: "apple",
      config: {
        clientId: getAppleClientId(),
        // A getter, so the secret is signed again when the current one expires
        get clientSecret() {
          return getAppleClientSecret();
        },
        disableSignUp: newSsoUsersDisabled(),
        mapProfileToUser: (profile: RawProfile) =>
          mapProfileToUser(
            "apple",
            { id: profile.sub, name: profile.name, email: profile.email },
            profile
          ),
      },
    }),
  },
  {
    id: "atlassian",
    defaultName: "Atlassian",
    flagEnvs: ["NEXT_PUBLIC_ATLASSIAN_ENABLED"],
    customNameEnv: "ATLASSIAN_CUSTOM_NAME",
    build: () =>
      generic(
        "atlassian",
        "Atlassian",
        process.env.ATLASSIAN_CLIENT_ID,
        process.env.ATLASSIAN_CLIENT_SECRET,
        {
          authorizationUrl: "https://auth.atlassian.com/authorize",
          tokenUrl: "https://auth.atlassian.com/oauth/token",
          userInfoUrl: "https://api.atlassian.com/me",
          scopes: [
            "write:jira-work",
            "read:jira-work",
            "read:jira-user",
            "offline_access",
            "read:me",
          ],
          authorizationUrlParams: {
            audience: "api.atlassian.com",
            prompt: "consent",
          },
          profile: (profile) => ({
            id: profile.account_id,
            name: profile.name,
            email: profile.email,
            image: profile.picture,
            username: profile.account_id,
          }),
        }
      ),
  },
  {
    id: "auth0",
    defaultName: "Auth0",
    flagEnvs: ["NEXT_PUBLIC_AUTH0_ENABLED"],
    customNameEnv: "AUTH0_CUSTOM_NAME",
    build: () =>
      generic(
        "auth0",
        "Auth0",
        process.env.AUTH0_CLIENT_ID,
        process.env.AUTH0_CLIENT_SECRET,
        {
          discoveryUrl: wellKnown(process.env.AUTH0_ISSUER),
          scopes: ["openid", "email", "profile"],
          pkce: true,
          getProfile: idTokenClaims,
          profile: (profile) => ({
            id: profile.sub,
            name: profile.nickname,
            email: profile.email,
            image: profile.picture,
          }),
        }
      ),
  },
  {
    id: "authentik",
    defaultName: "Authentik",
    flagEnvs: ["NEXT_PUBLIC_AUTHENTIK_ENABLED"],
    customNameEnv: "AUTHENTIK_CUSTOM_NAME",
    build: () =>
      generic(
        "authentik",
        "Authentik",
        process.env.AUTHENTIK_CLIENT_ID,
        process.env.AUTHENTIK_CLIENT_SECRET,
        {
          discoveryUrl: wellKnown(process.env.AUTHENTIK_ISSUER),
          scopes: ["openid", "email", "profile"],
          pkce: true,
          profile: oidcUserProfile,
        }
      ),
  },
  {
    id: "azure-ad-b2c",
    defaultName: "Azure AD B2C",
    flagEnvs: ["NEXT_PUBLIC_AZURE_AD_B2C_ENABLED"],
    customNameEnv: "AZURE_AD_B2C_CUSTOM_NAME",
    build: () => {
      const tenant = process.env.AZURE_AD_B2C_TENANT_NAME;
      const userFlow = process.env.AZURE_AD_B2C_PRIMARY_USER_FLOW;

      return generic(
        "azure-ad-b2c",
        "Azure Active Directory B2C",
        process.env.AZURE_AD_B2C_CLIENT_ID,
        process.env.AZURE_AD_B2C_CLIENT_SECRET,
        {
          discoveryUrl: wellKnown(
            `https://${tenant}.b2clogin.com/${tenant}.onmicrosoft.com/${userFlow}/v2.0`
          ),
          scopes: ["offline_access", "openid"],
          getProfile: idTokenClaims,
          profile: (profile) => ({
            id: profile.sub,
            name: profile.name,
            email: profile.emails?.[0],
            image: null,
          }),
        }
      );
    },
  },
  {
    id: "azure-ad",
    defaultName: "Azure AD",
    flagEnvs: ["NEXT_PUBLIC_AZURE_AD_ENABLED"],
    customNameEnv: "AZURE_AD_CUSTOM_NAME",
    build: () => {
      const tenant = process.env.AZURE_AD_TENANT_ID ?? "common";
      const clientId = process.env.AZURE_AD_CLIENT_ID;
      // Their discovery documents name the issuer
      // https://login.microsoftonline.com/{tenantid}/v2.0, which Better Auth
      // compares to the ID token's as is (NextAuth filled in the token's
      // tenant), so these use the endpoints directly
      const sharedTenant = ["common", "organizations", "consumers"].includes(
        tenant.toLowerCase()
      );

      return generic(
        "azure-ad",
        "Azure Active Directory",
        clientId,
        process.env.AZURE_AD_CLIENT_SECRET,
        {
          ...(sharedTenant
            ? {
                authorizationUrl: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/authorize`,
                tokenUrl: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`,
              }
            : {
                discoveryUrl: `https://login.microsoftonline.com/${tenant}/v2.0/.well-known/openid-configuration?appid=${clientId}`,
              }),
          scopes: ["openid", "profile", "email"],
          getProfile: async (tokens) => {
            const claims = await idTokenClaims(tokens);

            if (!claims) return null;

            // NextAuth stored the profile photo as the user's image
            const response = await fetch(
              "https://graph.microsoft.com/v1.0/me/photos/48x48/$value",
              { headers: bearer(tokens) }
            ).catch(() => null);

            if (response?.ok)
              try {
                const picture = Buffer.from(
                  await response.arrayBuffer()
                ).toString("base64");

                return {
                  ...claims,
                  image: `data:image/jpeg;base64, ${picture}`,
                };
              } catch {}

            return { ...claims, image: null };
          },
          profile: (profile) => ({
            id: profile.sub,
            name: profile.name,
            email: profile.email,
            image: profile.image ?? null,
          }),
        }
      );
    },
  },
  {
    id: "battlenet",
    defaultName: "Battle.net",
    flagEnvs: ["NEXT_PUBLIC_BATTLENET_ENABLED"],
    customNameEnv: "BATTLENET_CUSTOM_NAME",
    build: () =>
      generic(
        "battlenet",
        "Battle.net",
        process.env.BATTLENET_CLIENT_ID,
        process.env.BATTLENET_CLIENT_SECRET,
        {
          discoveryUrl: wellKnown(process.env.BATTLENET_ISSUER),
          scopes: ["openid"],
          profile: (profile) => ({
            id: profile.sub,
            name: profile.battle_tag,
            email: null,
            image: null,
          }),
        }
      ),
  },
  {
    id: "box",
    defaultName: "Box",
    flagEnvs: ["NEXT_PUBLIC_BOX_ENABLED"],
    customNameEnv: "BOX_CUSTOM_NAME",
    build: () =>
      generic(
        "box",
        "Box",
        process.env.BOX_CLIENT_ID,
        process.env.BOX_CLIENT_SECRET,
        {
          authorizationUrl: "https://account.box.com/api/oauth2/authorize",
          tokenUrl: "https://api.box.com/oauth2/token",
          userInfoUrl: "https://api.box.com/2.0/users/me",
          profile: (profile) => ({
            id: profile.id,
            name: profile.name,
            email: profile.login,
            image: profile.avatar_url,
          }),
        }
      ),
  },
  {
    id: "cognito",
    defaultName: "Cognito",
    flagEnvs: ["NEXT_PUBLIC_COGNITO_ENABLED"],
    customNameEnv: "COGNITO_CUSTOM_NAME",
    build: () =>
      generic(
        "cognito",
        "Cognito",
        process.env.COGNITO_CLIENT_ID,
        process.env.COGNITO_CLIENT_SECRET,
        {
          discoveryUrl: wellKnown(process.env.COGNITO_ISSUER),
          scopes: ["openid"],
          getProfile: idTokenClaims,
          profile: (profile) => ({
            id: profile.sub,
            name: profile.name,
            email: profile.email,
            image: profile.picture,
          }),
        }
      ),
  },
  {
    id: "coinbase",
    defaultName: "Coinbase",
    flagEnvs: ["NEXT_PUBLIC_COINBASE_ENABLED"],
    customNameEnv: "COINBASE_CUSTOM_NAME",
    build: () =>
      generic(
        "coinbase",
        "Coinbase",
        process.env.COINBASE_CLIENT_ID,
        process.env.COINBASE_CLIENT_SECRET,
        {
          authorizationUrl: "https://www.coinbase.com/oauth/authorize",
          tokenUrl: "https://api.coinbase.com/oauth/token",
          userInfoUrl: "https://api.coinbase.com/v2/user",
          scopes: ["wallet:user:email", "wallet:user:read"],
          profile: (profile) => ({
            id: profile.data.id,
            name: profile.data.name,
            email: profile.data.email,
            image: profile.data.avatar_url,
          }),
        }
      ),
  },
  {
    id: "discord",
    defaultName: "Discord",
    flagEnvs: ["NEXT_PUBLIC_DISCORD_ENABLED"],
    customNameEnv: "DISCORD_CUSTOM_NAME",
    build: () =>
      generic(
        "discord",
        "Discord",
        process.env.DISCORD_CLIENT_ID,
        process.env.DISCORD_CLIENT_SECRET,
        {
          authorizationUrl: "https://discord.com/api/oauth2/authorize",
          tokenUrl: "https://discord.com/api/oauth2/token",
          userInfoUrl: "https://discord.com/api/users/@me",
          scopes: ["identify", "email"],
          profile: (profile) => ({
            id: profile.id,
            name: profile.username,
            email: profile.email,
            image:
              profile.avatar === null
                ? `https://cdn.discordapp.com/embed/avatars/${
                    parseInt(profile.discriminator) % 5
                  }.png`
                : `https://cdn.discordapp.com/avatars/${profile.id}/${
                    profile.avatar
                  }.${profile.avatar?.startsWith("a_") ? "gif" : "png"}`,
          }),
        }
      ),
  },
  {
    id: "dropbox",
    defaultName: "Dropbox",
    flagEnvs: ["NEXT_PUBLIC_DROPBOX_ENABLED"],
    customNameEnv: "DROPBOX_CUSTOM_NAME",
    build: () =>
      generic(
        "dropbox",
        "Dropbox",
        process.env.DROPBOX_CLIENT_ID,
        process.env.DROPBOX_CLIENT_SECRET,
        {
          authorizationUrl: "https://www.dropbox.com/oauth2/authorize",
          tokenUrl: "https://api.dropboxapi.com/oauth2/token",
          scopes: ["account_info.read"],
          authorizationUrlParams: { token_access_type: "offline" },
          pkce: true,
          // Dropbox's API only takes POST requests
          getProfile: (tokens) =>
            getJson("https://api.dropboxapi.com/2/users/get_current_account", {
              method: "POST",
              headers: bearer(tokens),
            }),
          profile: (profile) => ({
            id: profile.account_id,
            name: profile.name?.display_name,
            email: profile.email,
            image: profile.profile_photo_url,
          }),
        }
      ),
  },
  {
    id: "duende-identityserver6",
    defaultName: "DuendeIdentityServer6",
    flagEnvs: ["NEXT_PUBLIC_DUENDE_IDS6_ENABLED"],
    customNameEnv: "DUENDE_IDS6_CUSTOM_NAME",
    build: () =>
      generic(
        "duende-identityserver6",
        "DuendeIdentityServer6",
        process.env.DUENDE_IDS6_ID,
        process.env.DUENDE_IDS6_SECRET,
        {
          discoveryUrl: wellKnown(process.env.DUENDE_IDS6_ISSUER),
          scopes: ["openid", "profile", "email"],
          pkce: true,
          getProfile: idTokenClaims,
          profile: (profile) => ({
            id: profile.sub,
            name: profile.name,
            email: profile.email,
            image: null,
          }),
        }
      ),
  },
  {
    id: "eveonline",
    defaultName: "EVE Online",
    flagEnvs: ["NEXT_PUBLIC_EVEONLINE_ENABLED"],
    customNameEnv: "EVEONLINE_CUSTOM_NAME",
    build: () =>
      generic(
        "eveonline",
        "EVE Online",
        process.env.EVE_CLIENT_ID,
        process.env.EVE_CLIENT_SECRET,
        {
          authorizationUrl: "https://login.eveonline.com/v2/oauth/authorize",
          tokenUrl: "https://login.eveonline.com/v2/oauth/token",
          userInfoUrl: "https://login.eveonline.com/oauth/verify",
          scopes: ["publicData"],
          profile: (profile) => ({
            id: String(profile.CharacterID),
            name: profile.CharacterName,
            email: null,
            image: `https://image.eveonline.com/Character/${profile.CharacterID}_128.jpg`,
          }),
        }
      ),
  },
  {
    id: "facebook",
    defaultName: "Facebook",
    flagEnvs: ["NEXT_PUBLIC_FACEBOOK_ENABLED"],
    customNameEnv: "FACEBOOK_CUSTOM_NAME",
    build: () =>
      generic(
        "facebook",
        "Facebook",
        process.env.FACEBOOK_CLIENT_ID,
        process.env.FACEBOOK_CLIENT_SECRET,
        {
          authorizationUrl: "https://www.facebook.com/v11.0/dialog/oauth",
          tokenUrl: "https://graph.facebook.com/oauth/access_token",
          scopes: ["email"],
          getProfile: (tokens) =>
            getJson(
              "https://graph.facebook.com/me?fields=id,name,email,picture",
              {
                headers: bearer(tokens),
              }
            ),
          profile: (profile) => ({
            id: profile.id,
            name: profile.name,
            email: profile.email,
            image: profile.picture?.data?.url,
          }),
        }
      ),
  },
  {
    id: "faceit",
    defaultName: "FACEIT",
    flagEnvs: ["NEXT_PUBLIC_FACEIT_ENABLED"],
    customNameEnv: "FACEIT_CUSTOM_NAME",
    build: () =>
      generic(
        "faceit",
        "FACEIT",
        process.env.FACEIT_CLIENT_ID,
        process.env.FACEIT_CLIENT_SECRET,
        {
          authorizationUrl:
            "https://accounts.faceit.com/accounts?redirect_popup=true",
          tokenUrl: "https://api.faceit.com/auth/v1/oauth/token",
          userInfoUrl: "https://api.faceit.com/auth/v1/resources/userinfo",
          profile: (profile) => ({
            id: profile.guid,
            name: profile.name,
            email: profile.email,
            image: profile.picture,
          }),
        }
      ),
  },
  {
    id: "foursquare",
    defaultName: "Foursquare",
    flagEnvs: ["NEXT_PUBLIC_FOURSQUARE_ENABLED"],
    customNameEnv: "FOURSQUARE_CUSTOM_NAME",
    build: () =>
      generic(
        "foursquare",
        "Foursquare",
        process.env.FOURSQUARE_CLIENT_ID,
        process.env.FOURSQUARE_CLIENT_SECRET,
        {
          authorizationUrl: "https://foursquare.com/oauth2/authenticate",
          tokenUrl: "https://foursquare.com/oauth2/access_token",
          getProfile: async (tokens) => {
            const url = new URL("https://api.foursquare.com/v2/users/self");
            url.searchParams.append(
              "v",
              process.env.FOURSQUARE_APIVERSION || "20230131"
            );
            url.searchParams.append("oauth_token", tokens.accessToken ?? "");

            return (await getJson(url.toString()))?.response?.user ?? null;
          },
          profile: (profile) => ({
            id: profile.id,
            name: `${profile.firstName} ${profile.lastName}`,
            email: profile.contact?.email,
            image: profile.photo
              ? `${profile.photo.prefix}original${profile.photo.suffix}`
              : null,
          }),
        }
      ),
  },
  {
    id: "freshbooks",
    defaultName: "Freshbooks",
    flagEnvs: ["NEXT_PUBLIC_FRESHBOOKS_ENABLED"],
    customNameEnv: "FRESHBOOKS_CUSTOM_NAME",
    build: () =>
      generic(
        "freshbooks",
        "Freshbooks",
        process.env.FRESHBOOKS_CLIENT_ID,
        process.env.FRESHBOOKS_CLIENT_SECRET,
        {
          authorizationUrl:
            "https://auth.freshbooks.com/service/auth/oauth/authorize",
          tokenUrl: "https://api.freshbooks.com/auth/oauth/token",
          userInfoUrl: "https://api.freshbooks.com/auth/api/v1/users/me",
          profile: (profile) => ({
            id: profile.response.id,
            name: `${profile.response.first_name} ${profile.response.last_name}`,
            email: profile.response.email,
          }),
        }
      ),
  },
  {
    id: "fusionauth",
    defaultName: "FusionAuth",
    flagEnvs: ["NEXT_PUBLIC_FUSIONAUTH_ENABLED"],
    customNameEnv: "FUSIONAUTH_CUSTOM_NAME",
    build: () => {
      const tenantId = process.env.FUSIONAUTH_TENANT_ID;

      return generic(
        "fusionauth",
        "FusionAuth",
        process.env.FUSIONAUTH_CLIENT_ID,
        process.env.FUSIONAUTH_SECRET,
        {
          discoveryUrl: tenantId
            ? `${wellKnown(process.env.FUSIONAUTH_ISSUER)}?tenantId=${tenantId}`
            : wellKnown(process.env.FUSIONAUTH_ISSUER),
          scopes: ["openid", "offline_access"],
          authorizationUrlParams: tenantId ? { tenantId } : undefined,
          pkce: true,
          profile: (profile) => ({
            id: profile.sub,
            email: profile.email,
            name: profile?.preferred_username,
          }),
        }
      );
    },
  },
  {
    id: "github",
    defaultName: "GitHub",
    flagEnvs: ["NEXT_PUBLIC_GITHUB_ENABLED"],
    customNameEnv: "GITHUB_CUSTOM_NAME",
    build: () =>
      generic(
        "github",
        "GitHub",
        process.env.GITHUB_ID,
        process.env.GITHUB_SECRET,
        {
          authorizationUrl: "https://github.com/login/oauth/authorize",
          tokenUrl: "https://github.com/login/oauth/access_token",
          scopes: ["read:user", "user:email"],
          getProfile: async (tokens) => {
            const profile = await getJson("https://api.github.com/user", {
              headers: bearer(tokens),
            });

            if (profile && !profile.email) {
              const emails = await getJson(
                "https://api.github.com/user/emails",
                { headers: { Authorization: `token ${tokens.accessToken}` } }
              );

              if (Array.isArray(emails) && emails.length)
                profile.email = (
                  emails.find((e: RawProfile) => e.primary) ?? emails[0]
                ).email;
            }

            return profile;
          },
          profile: (profile) => ({
            id: profile.id.toString(),
            name: profile.name ?? profile.login,
            email: profile.email,
            image: profile.avatar_url,
          }),
        }
      ),
  },
  {
    id: "gitlab",
    defaultName: "GitLab",
    flagEnvs: ["NEXT_PUBLIC_GITLAB_ENABLED"],
    customNameEnv: "GITLAB_CUSTOM_NAME",
    build: () => {
      const gitlab = process.env.GITLAB_AUTH_URL || "https://gitlab.com";

      return generic(
        "gitlab",
        "GitLab",
        process.env.GITLAB_CLIENT_ID,
        process.env.GITLAB_CLIENT_SECRET,
        {
          authorizationUrl: `${gitlab}/oauth/authorize`,
          tokenUrl: `${gitlab}/oauth/token`,
          userInfoUrl: `${gitlab}/api/v4/user`,
          scopes: ["read_user"],
          pkce: true,
          profile: (profile) => ({
            id: profile.id.toString(),
            name: profile.name ?? profile.username,
            email: profile.email,
            image: profile.avatar_url,
          }),
        }
      );
    },
  },
  {
    id: "google",
    defaultName: "Google",
    flagEnvs: ["NEXT_PUBLIC_GOOGLE_ENABLED"],
    customNameEnv: "GOOGLE_CUSTOM_NAME",
    build: () =>
      generic(
        "google",
        "Google",
        process.env.GOOGLE_CLIENT_ID,
        process.env.GOOGLE_CLIENT_SECRET,
        {
          discoveryUrl:
            "https://accounts.google.com/.well-known/openid-configuration",
          scopes: ["openid", "email", "profile"],
          pkce: true,
          getProfile: idTokenClaims,
          profile: (profile) => ({
            id: profile.sub,
            name: profile.name,
            email: profile.email,
            image: profile.picture,
          }),
        }
      ),
  },
  {
    id: "hubspot",
    defaultName: "HubSpot",
    flagEnvs: ["NEXT_PUBLIC_HUBSPOT_ENABLED"],
    customNameEnv: "HUBSPOT_CUSTOM_NAME",
    build: () =>
      generic(
        "hubspot",
        "HubSpot",
        process.env.HUBSPOT_CLIENT_ID,
        process.env.HUBSPOT_CLIENT_SECRET,
        {
          authorizationUrl: "https://app.hubspot.com/oauth/authorize",
          tokenUrl: "https://api.hubapi.com/oauth/v1/token",
          scopes: ["oauth"],
          authentication: "post",
          getProfile: (tokens) =>
            getJson(
              `https://api.hubapi.com/oauth/v1/access-tokens/${tokens.accessToken}`,
              { headers: { "Content-Type": "application/json" } }
            ),
          profile: (profile) => ({
            id: profile.user_id,
            name: profile.user,
            email: profile.user,
            image: null,
          }),
        }
      ),
  },
  {
    id: "identity-server4",
    defaultName: "IdentityServer4",
    flagEnvs: ["NEXT_PUBLIC_IDS4_ENABLED"],
    customNameEnv: "IDS4_CUSTOM_NAME",
    build: () =>
      generic(
        "identity-server4",
        "IdentityServer4",
        process.env.IdentityServer4_CLIENT_ID,
        process.env.IdentityServer4_CLIENT_SECRET,
        {
          discoveryUrl: wellKnown(process.env.IdentityServer4_Issuer),
          scopes: ["openid", "profile", "email"],
          pkce: true,
          getProfile: idTokenClaims,
          profile: (profile) => ({
            id: profile.sub,
            name: profile.name,
            email: profile.email,
            image: null,
          }),
        }
      ),
  },
  {
    id: "kakao",
    defaultName: "Kakao",
    flagEnvs: ["NEXT_PUBLIC_KAKAO_ENABLED"],
    customNameEnv: "KAKAO_CUSTOM_NAME",
    build: () =>
      generic(
        "kakao",
        "Kakao",
        process.env.KAKAO_CLIENT_ID,
        process.env.KAKAO_CLIENT_SECRET,
        {
          authorizationUrl: "https://kauth.kakao.com/oauth/authorize",
          tokenUrl: "https://kauth.kakao.com/oauth/token",
          userInfoUrl: "https://kapi.kakao.com/v2/user/me",
          authentication: "post",
          profile: (profile) => ({
            id: String(profile.id),
            name: profile.kakao_account?.profile?.nickname,
            email: profile.kakao_account?.email,
            image: profile.kakao_account?.profile?.profile_image_url,
          }),
        }
      ),
  },
  {
    id: "keycloak",
    defaultName: "Keycloak",
    flagEnvs: ["NEXT_PUBLIC_KEYCLOAK_ENABLED"],
    customNameEnv: "KEYCLOAK_CUSTOM_NAME",
    build: () =>
      generic(
        "keycloak",
        "Keycloak",
        process.env.KEYCLOAK_CLIENT_ID,
        process.env.KEYCLOAK_CLIENT_SECRET,
        {
          discoveryUrl: wellKnown(process.env.KEYCLOAK_ISSUER),
          scopes: ["openid", "email", "profile"],
          pkce: true,
          getProfile: idTokenClaims,
          profile: oidcUserProfile,
        }
      ),
  },
  {
    id: "line",
    defaultName: "LINE",
    flagEnvs: ["NEXT_PUBLIC_LINE_ENABLED"],
    customNameEnv: "LINE_CUSTOM_NAME",
    // LINE signs ID tokens with the channel secret, which a discovery document
    // can't verify, so they're read like NextAuth did from the token response
    build: () =>
      generic(
        "line",
        "LINE",
        process.env.LINE_CLIENT_ID,
        process.env.LINE_CLIENT_SECRET,
        {
          authorizationUrl: "https://access.line.me/oauth2/v2.1/authorize",
          tokenUrl: "https://api.line.me/oauth2/v2.1/token",
          scopes: ["openid", "profile"],
          getProfile: idTokenClaims,
          profile: (profile) => ({
            id: profile.sub,
            name: profile.name,
            email: profile.email,
            image: profile.picture,
          }),
        }
      ),
  },
  {
    id: "linkedin",
    defaultName: "LinkedIn",
    flagEnvs: ["NEXT_PUBLIC_LINKEDIN_ENABLED"],
    customNameEnv: "LINKEDIN_CUSTOM_NAME",
    build: () =>
      generic(
        "linkedin",
        "LinkedIn",
        process.env.LINKEDIN_CLIENT_ID,
        process.env.LINKEDIN_CLIENT_SECRET,
        {
          authorizationUrl: "https://www.linkedin.com/oauth/v2/authorization",
          tokenUrl: "https://www.linkedin.com/oauth/v2/accessToken",
          scopes: ["openid", "profile", "email"],
          authentication: "post",
          getProfile: async (tokens) => {
            const profile = await getJson(
              "https://api.linkedin.com/v2/me?projection=(id,localizedFirstName,localizedLastName,profilePicture(displayImage~digitalmediaAsset:playableStreams))",
              { headers: bearer(tokens) }
            );

            if (!profile) return null;

            const emailData = await getJson(
              "https://api.linkedin.com/v2/emailAddress?q=members&projection=(elements*(handle~))",
              { headers: bearer(tokens) }
            );

            return {
              ...profile,
              email: emailData?.elements?.[0]?.["handle~"]?.emailAddress,
            };
          },
          profile: (profile) => ({
            id: profile.id,
            name: `${profile.localizedFirstName} ${profile.localizedLastName}`,
            email: profile.email,
            image:
              profile.profilePicture?.["displayImage~"]?.elements?.[0]
                ?.identifiers?.[0]?.identifier,
          }),
        }
      ),
  },
  {
    id: "mailchimp",
    defaultName: "Mailchimp",
    flagEnvs: ["NEXT_PUBLIC_MAILCHIMP_ENABLED"],
    customNameEnv: "MAILCHIMP_CUSTOM_NAME",
    build: () =>
      generic(
        "mailchimp",
        "Mailchimp",
        process.env.MAILCHIMP_CLIENT_ID,
        process.env.MAILCHIMP_CLIENT_SECRET,
        {
          authorizationUrl: "https://login.mailchimp.com/oauth2/authorize",
          tokenUrl: "https://login.mailchimp.com/oauth2/token",
          userInfoUrl: "https://login.mailchimp.com/oauth2/metadata",
          profile: (profile) => ({
            id: profile.login.login_id,
            name: profile.accountname,
            email: profile.login.email,
            image: null,
          }),
        }
      ),
  },
  {
    id: "mailru",
    defaultName: "Mail.ru",
    flagEnvs: ["NEXT_PUBLIC_MAILRU_ENABLED"],
    customNameEnv: "MAILRU_CUSTOM_NAME",
    build: () =>
      generic(
        "mailru",
        "Mail.ru",
        process.env.MAILRU_CLIENT_ID,
        process.env.MAILRU_CLIENT_SECRET,
        {
          authorizationUrl: "https://oauth.mail.ru/login",
          tokenUrl: "https://oauth.mail.ru/token",
          userInfoUrl: "https://oauth.mail.ru/userinfo",
          scopes: ["userinfo"],
          profile: (profile) => ({
            id: profile.id,
            name: profile.name,
            email: profile.email,
            image: profile.image,
          }),
        }
      ),
  },
  {
    id: "naver",
    defaultName: "Naver",
    flagEnvs: ["NEXT_PUBLIC_NAVER_ENABLED"],
    customNameEnv: "NAVER_CUSTOM_NAME",
    build: () =>
      generic(
        "naver",
        "Naver",
        process.env.NAVER_CLIENT_ID,
        process.env.NAVER_CLIENT_SECRET,
        {
          authorizationUrl: "https://nid.naver.com/oauth2.0/authorize",
          tokenUrl: "https://nid.naver.com/oauth2.0/token",
          userInfoUrl: "https://openapi.naver.com/v1/nid/me",
          profile: (profile) => ({
            id: profile.response.id,
            name: profile.response.nickname,
            email: profile.response.email,
            image: profile.response.profile_image,
          }),
        }
      ),
  },
  {
    id: "netlify",
    defaultName: "Netlify",
    flagEnvs: ["NEXT_PUBLIC_NETLIFY_ENABLED"],
    customNameEnv: "NETLIFY_CUSTOM_NAME",
    build: () =>
      generic(
        "netlify",
        "Netlify",
        process.env.NETLIFY_CLIENT_ID,
        process.env.NETLIFY_CLIENT_SECRET,
        {
          authorizationUrl: "https://app.netlify.com/authorize",
          tokenUrl: "https://api.netlify.com/oauth/token",
          userInfoUrl: "https://api.netlify.com/api/v1/user",
          profile: (profile) => ({
            id: profile.id,
            name: profile.full_name,
            email: profile.email,
            image: profile.avatar_url,
          }),
        }
      ),
  },
  {
    id: "okta",
    defaultName: "Okta",
    flagEnvs: ["NEXT_PUBLIC_OKTA_ENABLED"],
    customNameEnv: "OKTA_CUSTOM_NAME",
    build: () =>
      generic(
        "okta",
        "Okta",
        process.env.OKTA_CLIENT_ID,
        process.env.OKTA_CLIENT_SECRET,
        {
          discoveryUrl: wellKnown(process.env.OKTA_ISSUER),
          scopes: ["openid", "email", "profile"],
          getProfile: idTokenClaims,
          profile: (profile) => ({
            id: profile.sub,
            name: profile.name ?? profile.preferred_username,
            email: profile.email,
            image: profile.picture,
          }),
        }
      ),
  },
  {
    id: "onelogin",
    defaultName: "OneLogin",
    flagEnvs: ["NEXT_PUBLIC_ONELOGIN_ENABLED"],
    customNameEnv: "ONELOGIN_CUSTOM_NAME",
    build: () =>
      generic(
        "onelogin",
        "OneLogin",
        process.env.ONELOGIN_CLIENT_ID,
        process.env.ONELOGIN_CLIENT_SECRET,
        {
          discoveryUrl: `${process.env.ONELOGIN_ISSUER}/oidc/2/.well-known/openid-configuration`,
          scopes: ["openid", "profile", "email"],
          getProfile: idTokenClaims,
          profile: (profile) => ({
            id: profile.sub,
            name: profile.nickname,
            email: profile.email,
            image: profile.picture,
          }),
        }
      ),
  },
  {
    id: "osso",
    defaultName: "Osso",
    flagEnvs: ["NEXT_PUBLIC_OSSO_ENABLED"],
    customNameEnv: "OSSO_CUSTOM_NAME",
    build: () =>
      generic(
        "osso",
        "Osso",
        process.env.OSSO_CLIENT_ID,
        process.env.OSSO_CLIENT_SECRET,
        {
          authorizationUrl: `${process.env.OSSO_ISSUER}oauth/authorize`,
          tokenUrl: `${process.env.OSSO_ISSUER}oauth/token`,
          userInfoUrl: `${process.env.OSSO_ISSUER}oauth/me`,
          profile: (profile) => ({
            id: profile.id,
            name: profile.name,
            email: profile.email,
            image: null,
          }),
        }
      ),
  },
  {
    id: "osu",
    defaultName: "Osu!",
    flagEnvs: ["NEXT_PUBLIC_OSU_ENABLED"],
    customNameEnv: "OSU_CUSTOM_NAME",
    build: () =>
      generic(
        "osu",
        "Osu!",
        process.env.OSU_CLIENT_ID,
        process.env.OSU_CLIENT_SECRET,
        {
          authorizationUrl: "https://osu.ppy.sh/oauth/authorize",
          tokenUrl: "https://osu.ppy.sh/oauth/token",
          userInfoUrl: "https://osu.ppy.sh/api/v2/me",
          scopes: ["identify"],
          profile: (profile) => ({
            id: profile.id,
            email: null,
            name: profile.username,
            image: profile.avatar_url,
          }),
        }
      ),
  },
  {
    id: "patreon",
    defaultName: "Patreon",
    flagEnvs: ["NEXT_PUBLIC_PATREON_ENABLED"],
    customNameEnv: "PATREON_CUSTOM_NAME",
    build: () =>
      generic(
        "patreon",
        "Patreon",
        process.env.PATREON_ID,
        process.env.PATREON_SECRET,
        {
          authorizationUrl: "https://www.patreon.com/oauth2/authorize",
          tokenUrl: "https://www.patreon.com/api/oauth2/token",
          userInfoUrl: "https://www.patreon.com/api/oauth2/api/current_user",
          scopes: ["identity", "identity[email]"],
          profile: (profile) => ({
            id: profile.data.id,
            name: profile.data.attributes.full_name,
            email: profile.data.attributes.email,
            image: profile.data.attributes.image_url,
          }),
        }
      ),
  },
  {
    id: "pinterest",
    defaultName: "Pinterest",
    flagEnvs: ["NEXT_PUBLIC_PINTEREST_ENABLED"],
    customNameEnv: "PINTEREST_CUSTOM_NAME",
    build: () =>
      generic(
        "pinterest",
        "Pinterest",
        process.env.PINTEREST_ID,
        process.env.PINTEREST_SECRET,
        {
          authorizationUrl: "https://www.pinterest.com/oauth",
          tokenUrl: "https://api.pinterest.com/v5/oauth/token",
          userInfoUrl: "https://api.pinterest.com/v5/user_account",
          scopes: ["user_accounts:read"],
          profile: (profile) => ({
            id: profile.username,
            name: profile.username,
            image: profile.profile_image,
            email: null,
          }),
        }
      ),
  },
  {
    id: "pipedrive",
    defaultName: "Pipedrive",
    flagEnvs: ["NEXT_PUBLIC_PIPEDRIVE_ENABLED"],
    customNameEnv: "PIPEDRIVE_CUSTOM_NAME",
    build: () =>
      generic(
        "pipedrive",
        "Pipedrive",
        process.env.PIPEDRIVE_CLIENT_ID,
        process.env.PIPEDRIVE_CLIENT_SECRET,
        {
          authorizationUrl: "https://oauth.pipedrive.com/oauth/authorize",
          tokenUrl: "https://oauth.pipedrive.com/oauth/token",
          userInfoUrl: "https://api.pipedrive.com/users/me",
          profile: ({ data: profile }) => ({
            id: String(profile.id),
            name: profile.name,
            email: profile.email,
            image: profile.icon_url,
          }),
        }
      ),
  },
  {
    id: "reddit",
    defaultName: "Reddit",
    flagEnvs: ["NEXT_PUBLIC_REDDIT_ENABLED"],
    customNameEnv: "REDDIT_CUSTOM_NAME",
    build: () =>
      generic(
        "reddit",
        "Reddit",
        process.env.REDDIT_CLIENT_ID,
        process.env.REDDIT_CLIENT_SECRET,
        {
          authorizationUrl: "https://www.reddit.com/api/v1/authorize",
          tokenUrl: "https://www.reddit.com/api/v1/access_token",
          userInfoUrl: "https://oauth.reddit.com/api/v1/me",
          scopes: ["identity"],
          profile: (profile) => ({
            id: profile.id,
            name: profile.name,
            email: null,
            image: null,
          }),
        }
      ),
  },
  {
    id: "salesforce",
    defaultName: "Salesforce",
    flagEnvs: ["NEXT_PUBLIC_SALESFORCE_ENABLED"],
    customNameEnv: "SALESFORCE_CUSTOM_NAME",
    build: () =>
      generic(
        "salesforce",
        "Salesforce",
        process.env.SALESFORCE_CLIENT_ID,
        process.env.SALESFORCE_CLIENT_SECRET,
        {
          authorizationUrl:
            "https://login.salesforce.com/services/oauth2/authorize",
          tokenUrl: "https://login.salesforce.com/services/oauth2/token",
          userInfoUrl: "https://login.salesforce.com/services/oauth2/userinfo",
          authorizationUrlParams: { display: "page" },
          profile: (profile) => ({
            id: profile.user_id,
            name: null,
            email: null,
            image: profile.picture,
          }),
        }
      ),
  },
  {
    id: "slack",
    defaultName: "Slack",
    flagEnvs: ["NEXT_PUBLIC_SLACK_ENABLED"],
    customNameEnv: "SLACK_CUSTOM_NAME",
    build: () =>
      generic(
        "slack",
        "Slack",
        process.env.SLACK_CLIENT_ID,
        process.env.SLACK_CLIENT_SECRET,
        {
          discoveryUrl: "https://slack.com/.well-known/openid-configuration",
          scopes: ["openid", "profile", "email"],
          profile: (profile) => ({
            id: profile.sub,
            name: profile.name,
            email: profile.email,
            image: profile.picture,
          }),
        }
      ),
  },
  {
    id: "spotify",
    defaultName: "Spotify",
    flagEnvs: ["NEXT_PUBLIC_SPOTIFY_ENABLED"],
    customNameEnv: "SPOTIFY_CUSTOM_NAME",
    build: () =>
      generic(
        "spotify",
        "Spotify",
        process.env.SPOTIFY_CLIENT_ID,
        process.env.SPOTIFY_CLIENT_SECRET,
        {
          authorizationUrl: "https://accounts.spotify.com/authorize",
          tokenUrl: "https://accounts.spotify.com/api/token",
          userInfoUrl: "https://api.spotify.com/v1/me",
          scopes: ["user-read-email"],
          profile: (profile) => ({
            id: profile.id,
            name: profile.display_name,
            email: profile.email,
            image: profile.images?.[0]?.url,
          }),
        }
      ),
  },
  {
    id: "strava",
    defaultName: "Strava",
    flagEnvs: ["NEXT_PUBLIC_STRAVA_ENABLED"],
    customNameEnv: "STRAVA_CUSTOM_NAME",
    build: () =>
      generic(
        "strava",
        "Strava",
        process.env.STRAVA_CLIENT_ID,
        process.env.STRAVA_CLIENT_SECRET,
        {
          authorizationUrl: "https://www.strava.com/api/v3/oauth/authorize",
          tokenUrl: "https://www.strava.com/api/v3/oauth/token",
          userInfoUrl: "https://www.strava.com/api/v3/athlete",
          scopes: ["read"],
          authorizationUrlParams: { approval_prompt: "auto" },
          authentication: "post",
          profile: (profile) => ({
            id: profile.id,
            name: `${profile.firstname} ${profile.lastname}`,
            email: null,
            image: profile.profile,
          }),
        }
      ),
  },
  {
    id: "synology",
    defaultName: "Synology",
    flagEnvs: ["NEXT_PUBLIC_SYNOLOGY_ENABLED"],
    customNameEnv: "SYNOLOGY_CUSTOM_NAME",
    build: () =>
      genericOidc({ id: "synology", name: "Synology", envPrefix: "SYNOLOGY" }),
  },
  {
    id: "todoist",
    defaultName: "Todoist",
    flagEnvs: ["NEXT_PUBLIC_TODOIST_ENABLED"],
    customNameEnv: "TODOIST_CUSTOM_NAME",
    build: () =>
      generic(
        "todoist",
        "Todoist",
        process.env.TODOIST_ID,
        process.env.TODOIST_SECRET,
        {
          authorizationUrl: "https://todoist.com/oauth/authorize",
          tokenUrl: "https://todoist.com/oauth/access_token",
          scopes: ["data:read"],
          authentication: "post",
          getProfile: async (tokens) =>
            (
              await getJson("https://api.todoist.com/sync/v9/sync", {
                method: "POST",
                headers: {
                  ...bearer(tokens),
                  "Content-Type": "application/json",
                },
                body: JSON.stringify({
                  sync_token: "*",
                  resource_types: '["user"]',
                }),
              })
            )?.user ?? null,
          profile: (profile) => ({
            id: profile.id,
            email: profile.email,
            name: profile.full_name,
            image: profile.avatar_big,
          }),
        }
      ),
  },
  {
    id: "twitch",
    defaultName: "Twitch",
    flagEnvs: ["NEXT_PUBLIC_TWITCH_ENABLED"],
    customNameEnv: "TWITCH_CUSTOM_NAME",
    build: () =>
      generic(
        "twitch",
        "Twitch",
        process.env.TWITCH_CLIENT_ID,
        process.env.TWITCH_CLIENT_SECRET,
        {
          discoveryUrl:
            "https://id.twitch.tv/oauth2/.well-known/openid-configuration",
          // The only way Twitch's discovery document lists, which NextAuth followed
          authentication: "post",
          scopes: ["openid", "user:read:email"],
          authorizationUrlParams: {
            claims: JSON.stringify({
              id_token: {
                email: null,
                picture: null,
                preferred_username: null,
              },
            }),
          },
          getProfile: idTokenClaims,
          profile: (profile) => ({
            id: profile.sub,
            name: profile.preferred_username,
            email: profile.email,
            image: profile.picture,
          }),
        }
      ),
  },
  {
    id: "united-effects",
    defaultName: "United Effects",
    flagEnvs: ["NEXT_PUBLIC_UNITED_EFFECTS_ENABLED"],
    customNameEnv: "UNITED_EFFECTS_CUSTOM_NAME",
    build: () =>
      generic(
        "united-effects",
        "United Effects",
        process.env.UNITED_EFFECTS_CLIENT_ID,
        process.env.UNITED_EFFECTS_CLIENT_SECRET,
        {
          discoveryUrl: wellKnown(process.env.UNITED_EFFECTS_ISSUER),
          scopes: ["openid", "email", "profile"],
          authorizationUrlParams: {
            resource: process.env.UNITED_EFFECTS_ISSUER as string,
          },
          pkce: true,
          getProfile: idTokenClaims,
          profile: (profile) => ({
            id: profile.sub,
            name: null,
            email: profile.email,
            image: null,
          }),
        }
      ),
  },
  {
    id: "vk",
    defaultName: "VK",
    flagEnvs: ["NEXT_PUBLIC_VK_ENABLED"],
    customNameEnv: "VK_CUSTOM_NAME",
    build: () =>
      generic(
        "vk",
        "VK",
        process.env.VK_CLIENT_ID,
        process.env.VK_CLIENT_SECRET,
        {
          authorizationUrl: "https://oauth.vk.com/authorize",
          tokenUrl: "https://oauth.vk.com/access_token?v=5.131",
          userInfoUrl:
            "https://api.vk.com/method/users.get?fields=photo_100&v=5.131",
          scopes: ["email"],
          authorizationUrlParams: { v: "5.131" },
          authentication: "post",
          profile: (result) => {
            const profile = result.response?.[0] ?? {};

            return {
              id: profile.id,
              name: [profile.first_name, profile.last_name]
                .filter(Boolean)
                .join(" "),
              email: null,
              image: profile.photo_100,
            };
          },
        }
      ),
  },
  {
    id: "wikimedia",
    defaultName: "Wikimedia",
    flagEnvs: ["NEXT_PUBLIC_WIKIMEDIA_ENABLED"],
    customNameEnv: "WIKIMEDIA_CUSTOM_NAME",
    build: () =>
      generic(
        "wikimedia",
        "Wikimedia",
        process.env.WIKIMEDIA_CLIENT_ID,
        process.env.WIKIMEDIA_CLIENT_SECRET,
        {
          authorizationUrl:
            "https://meta.wikimedia.org/w/rest.php/oauth2/authorize",
          tokenUrl: "https://meta.wikimedia.org/w/rest.php/oauth2/access_token",
          userInfoUrl:
            "https://meta.wikimedia.org/w/rest.php/oauth2/resource/profile",
          profile: (profile) => ({
            id: profile.sub,
            name: profile.username,
            email: profile.email,
          }),
        }
      ),
  },
  {
    id: "wordpress",
    defaultName: "WordPress.com",
    flagEnvs: ["NEXT_PUBLIC_WORDPRESS_ENABLED"],
    customNameEnv: "WORDPRESS_CUSTOM_NAME",
    build: () =>
      generic(
        "wordpress",
        "WordPress.com",
        process.env.WORDPRESS_CLIENT_ID,
        process.env.WORDPRESS_CLIENT_SECRET,
        {
          authorizationUrl: "https://public-api.wordpress.com/oauth2/authorize",
          tokenUrl: "https://public-api.wordpress.com/oauth2/token",
          userInfoUrl: "https://public-api.wordpress.com/rest/v1/me",
          scopes: ["auth"],
          profile: (profile) => ({
            id: profile.ID,
            name: profile.display_name,
            email: profile.email,
            image: profile.avatar_URL,
          }),
        }
      ),
  },
  {
    id: "yandex",
    defaultName: "Yandex",
    flagEnvs: ["NEXT_PUBLIC_YANDEX_ENABLED"],
    customNameEnv: "YANDEX_CUSTOM_NAME",
    build: () =>
      generic(
        "yandex",
        "Yandex",
        process.env.YANDEX_CLIENT_ID,
        process.env.YANDEX_CLIENT_SECRET,
        {
          authorizationUrl: "https://oauth.yandex.ru/authorize",
          tokenUrl: "https://oauth.yandex.ru/token",
          userInfoUrl: "https://login.yandex.ru/info?format=json",
          scopes: ["login:info", "login:email", "login:avatar"],
          profile: (profile) => ({
            id: profile.id,
            name:
              profile.display_name ?? profile.real_name ?? profile.first_name,
            email: profile.default_email ?? profile.emails?.[0] ?? null,
            image:
              !profile.is_avatar_empty && profile.default_avatar_id
                ? `https://avatars.yandex.net/get-yapic/${profile.default_avatar_id}/islands-200`
                : null,
          }),
        }
      ),
  },
  {
    id: "zitadel",
    defaultName: "ZITADEL",
    flagEnvs: ["NEXT_PUBLIC_ZITADEL_ENABLED"],
    customNameEnv: "ZITADEL_CUSTOM_NAME",
    build: () =>
      generic(
        "zitadel",
        "ZITADEL",
        process.env.ZITADEL_CLIENT_ID,
        process.env.ZITADEL_CLIENT_SECRET,
        {
          discoveryUrl: wellKnown(process.env.ZITADEL_ISSUER),
          scopes: ["openid", "email", "profile"],
          pkce: true,
          getProfile: idTokenClaims,
          profile: (profile) => ({
            id: profile.sub,
            name: profile.name,
            email: profile.email,
            image: profile.picture,
          }),
        }
      ),
  },
  {
    id: "zoho",
    defaultName: "Zoho",
    flagEnvs: ["NEXT_PUBLIC_ZOHO_ENABLED"],
    customNameEnv: "ZOHO_CUSTOM_NAME",
    build: () =>
      generic(
        "zoho",
        "Zoho",
        process.env.ZOHO_CLIENT_ID,
        process.env.ZOHO_CLIENT_SECRET,
        {
          authorizationUrl: "https://accounts.zoho.com/oauth/v2/auth",
          tokenUrl: "https://accounts.zoho.com/oauth/v2/token",
          userInfoUrl: "https://accounts.zoho.com/oauth/user/info",
          scopes: ["AaaServer.profile.Read"],
          profile: (profile) => ({
            id: profile.ZUID,
            name: `${profile.First_Name} ${profile.Last_Name}`,
            email: profile.Email,
            image: null,
          }),
        }
      ),
  },
  {
    id: "zoom",
    defaultName: "Zoom",
    // NEXT_PUBLIC_ZOOM_ENABLED_ENABLED was a typo that shipped; keep honoring
    // it for existing deployments that set it as a workaround
    flagEnvs: ["NEXT_PUBLIC_ZOOM_ENABLED", "NEXT_PUBLIC_ZOOM_ENABLED_ENABLED"],
    customNameEnv: "ZOOM_CUSTOM_NAME",
    build: () =>
      generic(
        "zoom",
        "Zoom",
        process.env.ZOOM_CLIENT_ID,
        process.env.ZOOM_CLIENT_SECRET,
        {
          authorizationUrl: "https://zoom.us/oauth/authorize",
          tokenUrl: "https://zoom.us/oauth/token",
          userInfoUrl: "https://api.zoom.us/v2/users/me",
          profile: (profile) => ({
            id: profile.id,
            name: `${profile.first_name} ${profile.last_name}`,
            email: profile.email,
            image: profile.pic_url,
          }),
        }
      ),
  },
  {
    id: "authelia",
    defaultName: "Authelia",
    flagEnvs: ["NEXT_PUBLIC_AUTHELIA_ENABLED"],
    customNameEnv: "AUTHELIA_CUSTOM_NAME",
    build: () =>
      genericOidc({ id: "authelia", name: "Authelia", envPrefix: "AUTHELIA" }),
  },
  {
    id: "oidc",
    defaultName: "OIDC",
    flagEnvs: ["NEXT_PUBLIC_OIDC_ENABLED"],
    customNameEnv: "OIDC_CUSTOM_NAME",
    build: () =>
      genericOidc({
        id: "oidc",
        name: process.env.OIDC_CUSTOM_NAME ?? "OIDC",
        envPrefix: "OIDC",
        scope: process.env.OIDC_SCOPES ?? "openid email profile",
      }),
  },
];
