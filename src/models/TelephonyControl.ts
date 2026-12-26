import { Schema, model } from "mongoose";
const lockSchema = new Schema({ _id: String, expiresAt: { type: Date, required: true, index: { expires: 0 } } });
export const TelephonyCallLock = model("TelephonyCallLock", lockSchema);
const rateSchema = new Schema({ _id: String, count: { type: Number, required: true }, expiresAt: { type: Date, required: true, index: { expires: 0 } } });
export const TelephonyRateBucket = model("TelephonyRateBucket", rateSchema);
