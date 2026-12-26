import mongoose, { Schema, type Document, type Model, type Types } from "mongoose";

export interface INineanceSipCredential extends Document {
  userId: Types.ObjectId;
  agentId: string;
  sipUsername: string;
  normalizedSipUsername: string;
  encryptedPassword: string;
  sipUri: string;
  websocketUrl: string;
  verifiedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<INineanceSipCredential>({
  userId: { type: Schema.Types.ObjectId, ref: "User", required: true, unique: true },
  agentId: { type: String, required: true, trim: true },
  sipUsername: { type: String, required: true, trim: true },
  normalizedSipUsername: { type: String, required: true, lowercase: true, trim: true, unique: true },
  encryptedPassword: { type: String, required: true, select: false },
  sipUri: { type: String, required: true, trim: true },
  websocketUrl: { type: String, required: true, trim: true },
  verifiedAt: { type: Date },
}, { timestamps: true });

export const NineanceSipCredential: Model<INineanceSipCredential> =
  mongoose.models.NineanceSipCredential ||
  mongoose.model<INineanceSipCredential>("NineanceSipCredential", schema);
