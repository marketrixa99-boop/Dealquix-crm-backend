import mongoose, { Schema, type Document, type Model, type Types } from "mongoose";

export interface INineanceAgentAssignment extends Document {
  userId: Types.ObjectId;
  agentId: string;
  agentName: string | null;
  agentEmail: string | null;
  extension: string | null;
  didNumber: string | null;
  sipUsername: string | null;
  lastSyncedAt: Date | null;
  assignedBy: Types.ObjectId;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<INineanceAgentAssignment>({
  userId: { type: Schema.Types.ObjectId, ref: "User", required: true, unique: true },
  agentId: { type: String, required: true, trim: true },
  agentName: { type: String, default: null, trim: true },
  agentEmail: { type: String, default: null, trim: true },
  extension: { type: String, default: null, trim: true },
  didNumber: { type: String, default: null, trim: true },
  sipUsername: { type: String, default: null, trim: true },
  lastSyncedAt: { type: Date, default: null },
  assignedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
  isActive: { type: Boolean, default: true, index: true },
}, { timestamps: true });

schema.index({ agentId: 1 }, { unique: true, partialFilterExpression: { isActive: true } });

export const NineanceAgentAssignment: Model<INineanceAgentAssignment> =
  mongoose.models.NineanceAgentAssignment ||
  mongoose.model<INineanceAgentAssignment>("NineanceAgentAssignment", schema);
