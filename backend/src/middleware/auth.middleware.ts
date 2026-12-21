import type {
  Request,
  Response,
  NextFunction,
} from "express";

import {
  verifyAccessToken,
} from "../utils/jwt";

export function authenticate(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  const authorization = req.headers.authorization;

  if (!authorization) {
    res.status(401).json({
      success: false,
      message: "Authentication required",
    });

    return;
  }

  const parts = authorization.split(" ");

  if (
    parts.length !== 2 ||
    parts[0].toLowerCase() !== "bearer" ||
    !parts[1]
  ) {
    res.status(401).json({
      success: false,
      message: "Invalid authorization header",
    });

    return;
  }

  try {
    const userId = verifyAccessToken(parts[1]);

    res.locals.userId = userId;

    next();

  } catch {
    res.status(401).json({
      success: false,
      message: "Invalid or expired access token",
    });
  }
}