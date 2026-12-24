import type { RequestHandler } from "express";
import { z } from "zod";
import { ROLES } from "../constants/roles.js";
import { Notification, NOTIFICATION_TYPES } from "../models/Notification.js";
import { User } from "../models/User.js";

const resetRequestSchema = z.object({
  email: z.string().trim().max(254).email().transform((email) => email.toLowerCase()),
}).strict();

export const requestPasswordResetController: RequestHandler = async (req, res, next) => {
  try {
    const { email } = resetRequestSchema.parse(req.body);
    const user = await User.findOne({ email, isActive: true }).select("_id name").lean();

    if (user) {
      const heads = await User.find({
        role: ROLES.HEAD,
        isActive: true,
        _id: { $ne: user._id },
      }).select("_id").lean();

      const hour = Math.floor(Date.now() / 3_600_000);
      for (const head of heads) {
        const dedupeKey = `password-reset:${user._id}:${head._id}:${hour}`;
        try {
          await Notification.updateOne({ dedupeKey }, {
            $setOnInsert: {
              dedupeKey,
              recipient: head._id,
              type: NOTIFICATION_TYPES.PASSWORD_RESET_REQUESTED,
              title: "Password reset requested",
              message: `A reset was requested for ${user.name}. Verify the requester before resetting the password.`,
              entityId: user._id,
              entityType: "User",
              isRead: false,
            },
          }, { upsert: true, timestamps: { updatedAt: false } });
        } catch (error) {
          if ((error as { code?: number })?.code !== 11000) throw error;
        }
      }
    }

    res.status(202).json({ success: true });
  } catch (error) {
    next(error);
  }
};
