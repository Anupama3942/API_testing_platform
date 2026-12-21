import type {
  Request,
  Response,
} from "express";

import {
  registerSchema,
  loginSchema,
} from "../validators/auth.validator";

import {
  registerUser,
  loginUser,
  getUserProfile,
  AuthError,
} from "../services/auth.service";

function handleError(
  error: unknown,
  res: Response
): void {
  if (error instanceof AuthError) {
    res.status(error.statusCode).json({
      success: false,
      message: error.message,
    });

    return;
  }

  console.error("Authentication operation failed");

  res.status(500).json({
    success: false,
    message: "Internal server error",
  });
}

// POST /api/auth/register

export async function register(
  req: Request,
  res: Response
): Promise<void> {
  const result = registerSchema.safeParse(
    req.body
  );

  if (!result.success) {
    res.status(400).json({
      success: false,
      message: "Validation failed",
      errors: result.error.issues.map(
        (issue) => ({
          field: issue.path.join("."),
          message: issue.message,
        })
      ),
    });

    return;
  }

  try {
    const user = await registerUser(
      result.data
    );

    res.status(201).json({
      success: true,
      message: "User registered successfully",
      data: user,
    });

  } catch (error) {
    handleError(error, res);
  }
}

// POST /api/auth/login

export async function login(
  req: Request,
  res: Response
): Promise<void> {
  const result = loginSchema.safeParse(
    req.body
  );

  if (!result.success) {
    res.status(400).json({
      success: false,
      message: "Invalid login data",
    });

    return;
  }

  try {
    const data = await loginUser(
      result.data
    );

    res.status(200).json({
      success: true,
      message: "Login successful",
      data,
    });

  } catch (error) {
    handleError(error, res);
  }
}

// GET /api/auth/me

export async function me(
  req: Request,
  res: Response
): Promise<void> {
  const userId = res.locals.userId;

  if (typeof userId !== "string") {
    res.status(401).json({
      success: false,
      message: "Authentication required",
    });

    return;
  }

  try {
    const user = await getUserProfile(
      userId
    );

    res.status(200).json({
      success: true,
      data: user,
    });

  } catch (error) {
    handleError(error, res);
  }
}