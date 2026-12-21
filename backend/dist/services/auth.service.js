"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.AuthError = void 0;
exports.registerUser = registerUser;
exports.loginUser = loginUser;
exports.getUserProfile = getUserProfile;
const client_1 = require("@prisma/client");
const database_1 = __importDefault(require("../config/database"));
const password_1 = require("../utils/password");
const jwt_1 = require("../utils/jwt");
class AuthError extends Error {
    statusCode;
    constructor(message, statusCode) {
        super(message);
        this.statusCode = statusCode;
        this.name = "AuthError";
    }
}
exports.AuthError = AuthError;
const publicUserSelect = {
    id: true,
    name: true,
    email: true,
    createdAt: true,
};
// Register user
async function registerUser(input) {
    const passwordHash = await (0, password_1.hashPassword)(input.password);
    try {
        const user = await database_1.default.user.create({
            data: {
                name: input.name,
                email: input.email,
                passwordHash,
            },
            select: publicUserSelect,
        });
        return user;
    }
    catch (error) {
        if (error instanceof
            client_1.Prisma.PrismaClientKnownRequestError &&
            error.code === "P2002") {
            throw new AuthError("Unable to register with this email", 409);
        }
        throw error;
    }
}
// Login user
async function loginUser(input) {
    const user = await database_1.default.user.findUnique({
        where: {
            email: input.email,
        },
    });
    if (!user) {
        throw new AuthError("Invalid email or password", 401);
    }
    const isPasswordValid = await (0, password_1.verifyPassword)(input.password, user.passwordHash);
    if (!isPasswordValid) {
        throw new AuthError("Invalid email or password", 401);
    }
    const accessToken = (0, jwt_1.generateAccessToken)(user.id);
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
// Get authenticated user profile
async function getUserProfile(userId) {
    const user = await database_1.default.user.findUnique({
        where: {
            id: userId,
        },
        select: publicUserSelect,
    });
    if (!user) {
        throw new AuthError("User account unavailable", 401);
    }
    return user;
}
