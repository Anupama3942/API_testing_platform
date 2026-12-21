import jwt from "jsonwebtoken";
import { env } from "../config/env";

const ISSUER = "api-monitoring-platform";
const AUDIENCE = "api-monitoring-users";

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

  if (
    typeof decoded === "string" ||
    typeof decoded.sub !== "string"
  ) {
    throw new Error("Invalid token payload");
  }

  return decoded.sub;
}