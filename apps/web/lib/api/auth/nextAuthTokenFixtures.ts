export const NEXTAUTH_FIXTURE_SECRET = "very_sensitive_secret";

// Made by next-auth 4.24 (encode from next-auth/jwt) with the secret above
export const nextAuthTokens = {
  // { id: 4242 } plus the iat, exp (year 2226) and jti next-auth adds, like an API key
  apiKey:
    "eyJhbGciOiJkaXIiLCJlbmMiOiJBMjU2R0NNIn0..5_4cZc4Dzqv8gTpH.5JuUtEYIzxRpIwNCNNnFTaSxkkRWX_H4jRdrMfbw5irg3FGZThgRJEZsYeroRwxJ9197UPeHv4Mgmnu_u9c0uQOo3IkHp9nxkLj28h73LyPYyNmls8Ou-vfg.eV-tv_5YiiG6iMMmzdxbFA",
  apiKeyJti: "515ed762-cf30-4273-8fbb-21ab001bdccb",
  // A web session, as the jwt callback built them
  webSession:
    "eyJhbGciOiJkaXIiLCJlbmMiOiJBMjU2R0NNIn0..EipipEVp4jSlVMzc.X8-YzjbAblsY2ZnFLT5O06otuQcktm7ySrohBJdCPtJrm_rMwCLX3QNOdoDsxUulyG2HPc03eqhHqRkxO8RBMoNI2YTeu7FBd7SKCmjSRqL4Jh0SSoYvu9-9BkvLicj22AzTfreH8irjU0s-YGP1hfPgJfRoK2DrbQYZ4qOFs_xDKCzwuj0UawDTj-IcySyJ4DRw33vGDWyK7MlMwuqQkdPpKz0JN8db3-JZKh6iaT3GrZPlU9VP1i419xGRgJrvH5_los4cQtr0IOijhRZ_PqyRsulJtIlHNUX_TSeQLaD7vQ.rYB7Wbm53J88Sykh6hk_3w",
  webSessionId: "6f2c1c0e-2d55-4a53-9f0e-5c3c6b7d8e9f",
  // Expired an hour after it was made
  expired:
    "eyJhbGciOiJkaXIiLCJlbmMiOiJBMjU2R0NNIn0..QLD2ej2v2mZNhk2d.B4smhhBStA3I96s2mTz-ETa7TduIcjloRAqKgiKG9yYl43FedwQmY8IzdW3hh94k8FKw5Mn9Rs6tl8Us0OuMfA7Q87lEes8EsWAm66vuDmuerZGmXAe_UIVf.KzZKp2FeIKrM4WlkePOMVg",
  // Encrypted with "a_different_secret"
  otherSecret:
    "eyJhbGciOiJkaXIiLCJlbmMiOiJBMjU2R0NNIn0..A9A4eVqb20AJK4sC.LqAXLW_lpxi34XA7HsJiT5SRq7IaET9-M0zwGhB8vb1pqZ-xX20C8pJKbRPQv33vXbE8yshT6MKewF-fA28LhxLhVVMJpVgpVRs2RrLwHmDPLP6E3mZ68gt1.cAao2I1ZOdGz1AkIHV7N8g",
};
