import jwt from "jsonwebtoken";
import { z } from "zod";
import { env } from "../config/env";

const ISSUER = "api-monitoring-platform";
const AUDIENCE = "api-monitoring-users";
const accessTokenClaims = z.object({
  sub: z.uuid(),
  exp: z.number().finite(),
});

export function generateAccessToken(
  userId: string
): string {
  return jwt.sign(
    {},
    env.JWT_SECRET,
    {
      subject: userId,
      expiresIn: env.JWT_EXPIRES_IN,
      algorithm: "HS256",
      issuer: ISSUER,
      audience: AUDIENCE,
    }
  );
}

export function verifyAccessToken(
  token: string
): string {
  const decoded = jwt.verify(
    token,
    env.JWT_SECRET,
    {
      algorithms: ["HS256"],
      issuer: ISSUER,
      audience: AUDIENCE,
    }
  );

  const claims = accessTokenClaims.safeParse(decoded);
  if (!claims.success) {
    throw new Error("Invalid token payload");
  }

  return claims.data.sub;
}
