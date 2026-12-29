import mongoose, { Schema, Document } from "mongoose";

export interface ICallLog extends Document {
  lead?: mongoose.Types.ObjectId;
  caller?: mongoose.Types.ObjectId;
  branch?: mongoose.Types.ObjectId;
  callId: string;
  /** Missing on older logs, which are all outbound. For inbound calls the customer is fromNumber. */
  direction?: "inbound" | "outbound";
  fromNumber: string;
  toNumber: string;
  callStatus: "started" | "answered" | "ended" | "missed" | "rejected" | "failed" | "requesting" | "requested" | "unknown";
  provider?: string;
  externalCallId?: string;
  providerCallId?: string;
  answeredAt?: Date;
  endedAt?: Date;
  requestErrorCode?: string;
  duration: number;
  recordingUrl?: string;
  createdAt: Date;
  updatedAt: Date;
}

const callLogSchema = new Schema<ICallLog>(
  {
    lead: { type: Schema.Types.ObjectId, ref: "Lead", index: true },
    caller: { type: Schema.Types.ObjectId, ref: "User", index: true },
    branch: { type: Schema.Types.ObjectId, ref: "Branch", index: true },
    callId: { type: String, required: true, unique: true, index: true },
    direction: { type: String, enum: ["inbound", "outbound"] },
    fromNumber: { type: String, default: "" },
    toNumber: { type: String, default: "" },
    callStatus: {
      type: String,
      enum: ["started", "answered", "ended", "missed", "rejected", "failed", "requesting", "requested", "unknown"],
      default: "started",
    },
    duration: { type: Number, default: 0 },
    recordingUrl: { type: String, default: "" },
    provider: { type: String, default: "9ance" },
    externalCallId: { type: String },
    providerCallId: { type: String },
    answeredAt: { type: Date },
    endedAt: { type: Date },
    requestErrorCode: { type: String },
  },
  { timestamps: true }
);

export const CallLog = mongoose.model<ICallLog>("CallLog", callLogSchema);
