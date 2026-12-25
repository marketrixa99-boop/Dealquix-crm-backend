import { Schema, model } from "mongoose";

// Preserve existing MongoDB collection names so active call-control state survives provider cleanup.
const lockSchema = new Schema({
  _id: String,
  expiresAt: { type: Date, required: true, index: { expires: 0 } },
});
export const CallLock = model("CallLock", lockSchema, "dialixacalllocks");

const rateSchema = new Schema({
  _id: String,
  count: { type: Number, required: true },
  expiresAt: { type: Date, required: true, index: { expires: 0 } },
});
export const CallRateBucket = model("CallRateBucket", rateSchema, "dialixaratebuckets");
