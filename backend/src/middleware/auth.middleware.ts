import type {
  Request,
  Response,
  NextFunction,
} from "express";

import { accountLookup } from "../services/auth.service";
import {
  verifyAccessToken,
} from "../utils/jwt";

function readVerifiedUserId(req: Request, res: Response): string | undefined {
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
    return verifyAccessToken(parts[1]);
  } catch {
    res.status(401).json({
      success: false,
      message: "Invalid or expired access token",
    });
  }
}

function requireAccount<Account extends { id: string }>(
  findAccount: (userId: string) => PromiseLike<Account | null>
) {
  return async function checkAccount(
    req: Request,
    res: Response<unknown, { userId: string; account: Account }>,
    next: NextFunction
  ): Promise<void> {
    const userId = readVerifiedUserId(req, res);
    if (!userId) return;

    let account: Account | null;
    try {
      account = await findAccount(userId);
    } catch {
      console.error("Authenticated account lookup failed");
      res.status(500).json({ success: false, message: "Internal server error" });
      return;
    }

    if (!account) {
      res.status(401).json({ success: false, message: "User account unavailable" });
      return;
    }

    res.locals.userId = account.id;
    res.locals.account = account;
    next();
  };
}

export const authenticate = requireAccount((userId) => accountLookup.findId(userId));
export const authenticateProfile = requireAccount((userId) => accountLookup.findProfile(userId));
