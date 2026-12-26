import type { NextFunction, Request, Response } from "express";
import axios from "axios";
import { ZodError } from "zod";
import { AppError } from "../utils/AppError.js";

export const errorHandler = (
  error: unknown,
  _req: Request,
  res: Response,
  _next: NextFunction
) => {
  // Never log Axios request config/headers: they can contain bearer tokens.
  if (axios.isAxiosError(error)) {
    console.error("[HTTP_ERROR]", {
      message: error.message,
      code: error.code,
      status: error.response?.status,
      method: error.config?.method,
      url: error.config?.url,
    });
  } else if (error instanceof Error) {
    console.error("[APPLICATION_ERROR]", { name: error.name, message: error.message, stack: error.stack });
  } else {
    console.error("[UNKNOWN_ERROR]", { type: typeof error });
  }

  // 1. Handle Zod Validation Errors (Returns HTTP 400)
  if (error instanceof ZodError) {
    const issue = error.issues[0];
    return res.status(400).json({
      success: false,
      message: issue ? `${issue.path.join(".")}: ${issue.message}` : "Validation error",
      code: "VALIDATION_ERROR",
      errors: error.flatten().fieldErrors,
    });
  }

  // 2. Handle Custom App Errors
  if (error instanceof AppError) {
    return res.status(error.statusCode).json({
      success: false,
      message: error.message,
      code: error.code,
    });
  }

  // 3. Fallback Internal Server Error (Returns HTTP 500)
  return res.status(500).json({
    success: false,
    message: "Internal server error",
    code: "INTERNAL_SERVER_ERROR",
  });
};