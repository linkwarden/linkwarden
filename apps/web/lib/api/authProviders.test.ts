import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { genericOAuth } from "better-auth/plugins/generic-oauth";

const loadProviders = async () => {
  vi.resetModules();
  return await import("@/lib/api/authProviders");
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("discoveryDocumentUrl", () => {
  it("adds the discovery document's path to an issuer, like openid-client", async () => {
    const { discoveryDocumentUrl } = await loadProviders();

    expect(discoveryDocumentUrl("https://auth.example.com")).toBe(
      "https://auth.example.com/.well-known/openid-configuration"
    );
    expect(discoveryDocumentUrl("https://auth.example.com/")).toBe(
      "https://auth.example.com/.well-known/openid-configuration"
    );
    expect(
      discoveryDocumentUrl("https://auth.example.com/application/o/linkwarden/")
    ).toBe(
      "https://auth.example.com/application/o/linkwarden/.well-known/openid-configuration"
    );
    expect(discoveryDocumentUrl("https://auth.example.com/realms/home")).toBe(
      "https://auth.example.com/realms/home/.well-known/openid-configuration"
    );
  });

  it("leaves a full discovery URL, its query and anything unreadable alone", async () => {
    const { discoveryDocumentUrl } = await loadProviders();

    for (const url of [
      "https://auth.example.com/.well-known/openid-configuration",
      "https://auth.example.com/realms/home/.well-known/openid-configuration?x=1",
      "not a url",
    ])
      expect(discoveryDocumentUrl(url)).toBe(url);

    expect(discoveryDocumentUrl("https://auth.example.com/o?tenant=a")).toBe(
      "https://auth.example.com/o/.well-known/openid-configuration?tenant=a"
    );
    expect(discoveryDocumentUrl(undefined)).toBeUndefined();
  });
});

describe("buildEnabledAuthProviders", () => {
  it("leaves out a provider without its client ID or secret, saying why, and keeps the rest", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("NEXT_PUBLIC_GITHUB_ENABLED", "true");
    vi.stubEnv("GITHUB_ID", "github-id");
    vi.stubEnv("GITHUB_SECRET", "");
    // The names .env.sample gives, which isn't what the code reads
    vi.stubEnv("NEXT_PUBLIC_FORTYTWO_ENABLED", "true");
    vi.stubEnv("FORTYTWO_CLIENT_ID", "42-id");
    vi.stubEnv("FORTYTWO_CLIENT_SECRET", "42-secret");
    vi.stubEnv("NEXT_PUBLIC_GITLAB_ENABLED", "true");
    vi.stubEnv("GITLAB_CLIENT_ID", "gitlab-id");
    vi.stubEnv("GITLAB_CLIENT_SECRET", "gitlab-secret");

    const { buildEnabledAuthProviders } = await loadProviders();
    const built = buildEnabledAuthProviders();

    expect(
      built.map((provider) =>
        provider.kind === "generic" ? provider.config.providerId : "apple"
      )
    ).toEqual(["gitlab"]);
    expect(errors).toHaveBeenCalledWith(
      "Sign-in with GitHub is turned off: its client secret isn't set."
    );
    expect(errors).toHaveBeenCalledWith(
      "Sign-in with 42 School is turned off: its client ID isn't set."
    );
  });

  it("leaves out Apple when its keys are missing", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("NEXT_PUBLIC_APPLE_ENABLED", "true");
    vi.stubEnv("APPLE_CLIENT_ID", "app.linkwarden.test");
    vi.stubEnv("APPLE_PRIVATE_KEY", "");
    vi.stubEnv("APPLE_TEAM_ID", "");

    const { buildEnabledAuthProviders } = await loadProviders();

    expect(buildEnabledAuthProviders()).toEqual([]);
    expect(errors).toHaveBeenCalledWith(
      expect.stringMatching(/^Sign-in with Apple is turned off: /)
    );
  });

  it("sends Twitch the client secret in the body, the only way its discovery document lists", async () => {
    vi.stubEnv("NEXT_PUBLIC_TWITCH_ENABLED", "true");
    vi.stubEnv("TWITCH_CLIENT_ID", "twitch-id");
    vi.stubEnv("TWITCH_CLIENT_SECRET", "twitch-secret");

    const { buildEnabledAuthProviders } = await loadProviders();
    const [twitch] = buildEnabledAuthProviders();

    expect(twitch.kind === "generic" && twitch.config.authentication).toBe(
      "post"
    );
  });
});

// Azure AD's shared endpoints ("common", the default when AZURE_AD_TENANT_ID
// isn't set, "organizations" and "consumers") publish the issuer as
// https://login.microsoftonline.com/{tenantid}/v2.0, while the ID tokens carry
// the user's own tenant. These run the azure-ad provider through Better Auth
// with Microsoft's documents faked.
describe("Azure AD sign-in", () => {
  const tenant = "72f988bf-86f1-41af-91ab-2d7cd011db47";
  const clientId = "azure-client-id";
  let idToken: string;
  let jwk: Record<string, unknown>;

  async function fakeMicrosoft(input: RequestInfo | URL) {
    const url = String(input instanceof Request ? input.url : input);
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), {
        headers: { "content-type": "application/json" },
      });

    if (url.includes("/.well-known/openid-configuration")) {
      const segment = url.split("login.microsoftonline.com/")[1].split("/")[0];
      const shared = ["common", "organizations", "consumers"].includes(segment);

      return json({
        issuer: shared
          ? "https://login.microsoftonline.com/{tenantid}/v2.0"
          : `https://login.microsoftonline.com/${tenant}/v2.0`,
        authorization_endpoint: `https://login.microsoftonline.com/${segment}/oauth2/v2.0/authorize`,
        token_endpoint: `https://login.microsoftonline.com/${segment}/oauth2/v2.0/token`,
        userinfo_endpoint: "https://graph.microsoft.com/oidc/userinfo",
        jwks_uri: `https://login.microsoftonline.com/${segment}/discovery/v2.0/keys`,
        id_token_signing_alg_values_supported: ["RS256"],
        token_endpoint_auth_methods_supported: [
          "client_secret_post",
          "private_key_jwt",
          "client_secret_basic",
        ],
      });
    }

    if (url.includes("/discovery/v2.0/keys")) return json({ keys: [jwk] });

    // The profile photo
    return new Response("not found", { status: 404 });
  }

  async function azureProvider(tenantId: string | undefined) {
    vi.stubEnv("NEXT_PUBLIC_AZURE_AD_ENABLED", "true");
    vi.stubEnv("AZURE_AD_CLIENT_ID", clientId);
    vi.stubEnv("AZURE_AD_CLIENT_SECRET", "azure-client-secret");
    vi.stubEnv("AZURE_AD_TENANT_ID", tenantId as string);

    if (tenantId === undefined) delete process.env.AZURE_AD_TENANT_ID;

    const { buildEnabledAuthProviders } = await loadProviders();
    const [built] = buildEnabledAuthProviders();

    if (built?.kind !== "generic") throw new Error("expected Azure AD");

    const errors: string[] = [];
    const ctx: any = {
      logger: {
        error: (message: string) => errors.push(message),
        warn: () => {},
        info: () => {},
        debug: () => {},
      },
      socialProviders: [],
    };
    const { context } = (await genericOAuth({ config: [built.config] }).init!(
      ctx
    )) as any;
    const provider = context.socialProviders.find(
      (p: any) => p.id === "azure-ad"
    );

    return { provider, errors };
  }

  async function signIn(tenantId: string | undefined) {
    const { provider, errors } = await azureProvider(tenantId);
    const info = await provider.getUserInfo({ idToken, accessToken: "at" });

    return { email: info?.user?.email ?? null, errors };
  }

  beforeAll(async () => {
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    jwk = {
      ...(await exportJWK(publicKey)),
      kid: "k1",
      alg: "RS256",
      use: "sig",
    };
    idToken = await new SignJWT({
      tid: tenant,
      oid: "object-id",
      email: "person@contoso.example",
      name: "Person",
    })
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer(`https://login.microsoftonline.com/${tenant}/v2.0`)
      .setSubject("person-sub")
      .setAudience(clientId)
      .setIssuedAt()
      .setExpirationTime("10m")
      .sign(privateKey);
  });

  afterAll(() => {
    vi.unstubAllGlobals();
  });

  // vi.restoreAllMocks in afterEach would undo a stub made in beforeAll
  const stubMicrosoft = () => vi.stubGlobal("fetch", vi.fn(fakeMicrosoft));

  it("works with a tenant id, checking the ID token against Microsoft's keys", async () => {
    stubMicrosoft();
    const result = await signIn(tenant);

    expect(result.errors).toEqual([]);
    expect(result.email).toBe("person@contoso.example");
  });

  it("works on the default (common) tenant, as it did with NextAuth", async () => {
    stubMicrosoft();
    const result = await signIn(undefined);

    expect(result.errors).toEqual([]);
    expect(result.email).toBe("person@contoso.example");
  });

  it("works on the organizations and consumers tenants", async () => {
    stubMicrosoft();

    for (const shared of ["organizations", "consumers", "Common"]) {
      const result = await signIn(shared);

      expect(result.errors, shared).toEqual([]);
      expect(result.email, shared).toBe("person@contoso.example");
    }
  });

  it("sends a shared tenant's sign-ins to that tenant's endpoints", async () => {
    stubMicrosoft();
    const { provider } = await azureProvider("organizations");
    const url: URL = await provider.createAuthorizationURL({
      state: "state",
      codeVerifier: "verifier",
      redirectURI: "https://links.example.com/api/v1/auth/callback/azure-ad",
    });

    expect(url.origin + url.pathname).toBe(
      "https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize"
    );
    expect(url.searchParams.get("client_id")).toBe(clientId);
  });
});
