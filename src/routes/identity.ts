import { Router, type RequestHandler } from "express";

import {
  authUnavailable,
  createVerifyToken,
  currentIdentity,
  verifyAdmin,
  verifyOwner,
  verifyProfileOwner,
  verifyRenter,
  type IdentityOptions,
} from "../auth/middleware.js";

export function identityRoutes(options?: IdentityOptions) {
  const router = Router();
  const verifyToken: RequestHandler = options
    ? createVerifyToken(options)
    : (_request, response) => authUnavailable(response);
  const profile: RequestHandler = (_request, response) => {
    response.json({ data: currentIdentity(response) });
  };

  router.get("/me", verifyToken, profile);
  router.get("/users/:id", verifyToken, verifyProfileOwner, profile);
  router.get("/dashboard/customer", verifyToken, verifyRenter, profile);
  router.get("/dashboard/owner", verifyToken, verifyOwner, profile);
  router.get("/dashboard/admin", verifyToken, verifyAdmin, profile);
  return router;
}
