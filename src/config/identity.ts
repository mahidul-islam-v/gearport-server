export function loadIdentityConfig(env: NodeJS.ProcessEnv) {
  const issuer = env.AUTH_ORIGIN?.trim();
  if (!issuer) return undefined;

  let url: URL;
  try {
    url = new URL(issuer);
  } catch {
    throw new Error("Invalid environment configuration (AUTH_ORIGIN).");
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
    (issuer !== url.origin && issuer !== `${url.origin}/`)
  ) {
    throw new Error("Invalid environment configuration (AUTH_ORIGIN).");
  }
  return { issuer: url.origin, audience: "gearport-api" };
}
