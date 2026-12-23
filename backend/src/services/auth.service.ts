import { Prisma } from "@prisma/client";

import { queryDatabase } from "../config/database";

import {
  hashPassword,
  verifyPassword,
} from "../utils/password";

import {
  generateAccessToken,
} from "../utils/jwt";

import type {
  RegisterInput,
  LoginInput,
} from "../validators/auth.validator";

export class AuthError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number
  ) {
    super(message);
    this.name = "AuthError";
  }
}

const publicUserSelect = {
  id: true,
  name: true,
  email: true,
  createdAt: true,
} satisfies Prisma.UserSelect;

export type PublicUser = Prisma.UserGetPayload<{ select: typeof publicUserSelect }>;

export const accountLookup = {
  findId(userId: string) {
    return queryDatabase((db) => db.user.findUnique({ where: { id: userId }, select: { id: true } }));
  },

  findProfile(userId: string) {
    return queryDatabase((db) => db.user.findUnique({ where: { id: userId }, select: publicUserSelect }));
  },
};

// Register user

export async function registerUser(
  input: RegisterInput
) {
  const passwordHash = await hashPassword(
    input.password
  );

  try {
    const user = await queryDatabase((db) => db.user.create({
      data: {
        name: input.name,
        email: input.email,
        passwordHash,
      },

      select: publicUserSelect,
    }));

    return user;

  } catch (error) {
    if (
      error instanceof
        Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      throw new AuthError(
        "Unable to register with this email",
        409
      );
    }

    throw error;
  }
}

// Login user

export async function loginUser(
  input: LoginInput
) {
  const user = await queryDatabase((db) => db.user.findUnique({
    where: {
      email: input.email,
    },
  }));

  if (!user) {
    throw new AuthError(
      "Invalid email or password",
      401
    );
  }

  const isPasswordValid = await verifyPassword(
    input.password,
    user.passwordHash
  );

  if (!isPasswordValid) {
    throw new AuthError(
      "Invalid email or password",
      401
    );
  }

  const accessToken = generateAccessToken(
    user.id
  );

  return {
    accessToken,

    tokenType: "Bearer",

    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      createdAt: user.createdAt,
    },
  };
}
