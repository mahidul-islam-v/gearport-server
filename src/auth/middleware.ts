import type { RequestHandler, Response } from "express";
import { createRemoteJWKSet, errors, jwtVerify } from "jose";
import { type ClientSession, type Db, ObjectId } from "mongodb";

export const roles = ["customer", "owner", "admin"] as const;
export type Role = (typeof roles)[number];

type Identity = {
  id: string;
  role: Role;
  name: string;
  email: string;
  image: string | null;
  phone?: string;
  address?: string;
};

export type IdentityOptions = {
  db: Db;
  issuer: string;
  audience: string;
};

export function authUnavailable(response: Response) {
  response.status(503).json({
    error: {
      code: "AUTH_UNAVAILABLE",
      message: "Sign-in services are temporarily unavailable.",
    },
  });
}

export function unauthenticated(response: Response) {
  response.set("WWW-Authenticate", "Bearer");
  response.status(401).json({
    error: { code: "UNAUTHENTICATED", message: "Sign in to continue." },
  });
}

export function forbidden(response: Response) {
  response.status(403).json({
    error: {
      code: "FORBIDDEN",
      message: "You do not have access to this resource.",
    },
  });
}

export function identityCors(issuer: string): RequestHandler {
  return (request, response, next) => {
    response.vary("Origin");
    const origin = request.get("Origin");
    if (!origin) return next();
    if (origin !== issuer) return forbidden(response);

    response.set("Access-Control-Allow-Origin", issuer);
    if (request.method !== "OPTIONS") return next();

    response.set(
      "Access-Control-Allow-Methods",
      "GET, HEAD, POST, PATCH, DELETE, OPTIONS",
    );
    response.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
    response.sendStatus(204);
  };
}

const invalidTokenCodes = new Set([
  "ERR_JWS_INVALID",
  "ERR_JWS_SIGNATURE_VERIFICATION_FAILED",
  "ERR_JWT_INVALID",
  "ERR_JWT_EXPIRED",
  "ERR_JWT_CLAIM_VALIDATION_FAILED",
  "ERR_JWKS_NO_MATCHING_KEY",
  "ERR_JOSE_ALG_NOT_ALLOWED",
  "ERR_JOSE_NOT_SUPPORTED",
]);

function objectId(value: unknown) {
  return typeof value === "string" && /^[a-f0-9]{24}$/i.test(value)
    ? new ObjectId(value)
    : null;
}

export function findActiveSession(
  db: Db,
  userId: ObjectId,
  sessionId: ObjectId,
  session?: ClientSession,
) {
  return db
    .collection<{ userId: ObjectId; expiresAt: Date }>("sessions")
    .findOne(
      { _id: sessionId, userId, expiresAt: { $gt: new Date() } },
      { session, projection: { _id: 1 } },
    );
}

export function createVerifyToken({
  db,
  issuer,
  audience,
}: IdentityOptions): RequestHandler {
  const jwks = createRemoteJWKSet(new URL("/api/auth/jwks", issuer), {
    timeoutDuration: 3000,
  });
  const users = db.collection<Omit<Identity, "id">>("users");

  return async (request, response, next) => {
    const token = /^Bearer ([\w-]+\.[\w-]+\.[\w-]+)$/i.exec(
      request.get("Authorization") ?? "",
    )?.[1];
    if (!token || token.length > 4096) return unauthenticated(response);

    try {
      const { payload } = await jwtVerify(token, jwks, {
        issuer,
        audience,
        algorithms: ["EdDSA"],
        requiredClaims: ["exp", "iat", "sub", "sid"],
      });
      const userId = objectId(payload.sub);
      const sessionId = objectId(payload.sid);
      if (!userId || !sessionId) return unauthenticated(response);

      const [user, session] = await Promise.all([
        users.findOne(
          { _id: userId },
          {
            projection: {
              role: 1,
              name: 1,
              email: 1,
              image: 1,
              phone: 1,
              address: 1,
            },
          },
        ),
        findActiveSession(db, userId, sessionId),
      ]);
      if (!user || !session || !roles.includes(user.role))
        return unauthenticated(response);

      const identity: Identity = {
        id: userId.toHexString(),
        role: user.role,
        name: user.name,
        email: user.email,
        image: user.image ?? null,
      };
      if (typeof user.phone === "string") identity.phone = user.phone;
      if (typeof user.address === "string") identity.address = user.address;
      response.locals.identity = identity;
      response.locals.sessionId = sessionId;
    } catch (error) {
      if (
        error instanceof errors.JOSEError &&
        invalidTokenCodes.has(error.code)
      ) {
        return unauthenticated(response);
      }
      return authUnavailable(response);
    }
    next();
  };
}

export function currentIdentity(response: Response): Identity | undefined {
  return response.locals.identity;
}

export function currentSessionId(response: Response): ObjectId | undefined {
  return response.locals.sessionId;
}

function requireRole(role: Role): RequestHandler {
  return (_request, response, next) => {
    const identity = currentIdentity(response);
    if (!identity) return unauthenticated(response);
    if (identity.role !== role) return forbidden(response);
    next();
  };
}

export const verifyRenter = requireRole("customer");
export const verifyOwner = requireRole("owner");
export const verifyAdmin = requireRole("admin");

export const verifyProfileOwner: RequestHandler = (request, response, next) => {
  const identity = currentIdentity(response);
  if (!identity) return unauthenticated(response);
  if (identity.id !== request.params.id) return forbidden(response);
  next();
};
