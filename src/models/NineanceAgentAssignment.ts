import mongoose, { Schema, type Document, type Model, type Types } from "mongoose";

export interface INineanceAgentAssignment extends Document {
  userId: Types.ObjectId;
  agentId: string;
  assignedBy: Types.ObjectId;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<INineanceAgentAssignment>({
  userId: { type: Schema.Types.ObjectId, ref: "User", required: true, unique: true },
  agentId: { type: String, required: true, trim: true },
  assignedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
  isActive: { type: Boolean, default: true, index: true },
}, { timestamps: true });

schema.index({ agentId: 1 }, { unique: true, partialFilterExpression: { isActive: true } });

export const NineanceAgentAssignment: Model<INineanceAgentAssignment> =
  mongoose.models.NineanceAgentAssignment ||
  mongoose.model<INineanceAgentAssignment>("NineanceAgentAssignment", schema);
