import type { Db } from "mongodb";
import { liveConfigSchema } from "../../lib/live-config";
export async function migrateLiveVoice(db: Db, direction: "up" | "down") {
  const assistants = db.collection("assistants");
  if (direction === "up") return assistants.updateMany({ _liveVoiceV1: { $exists: false } }, [
    { $set: { _liveVoiceV1: {
      hadMode: { $ne: [{ $type: "$voiceMode" }, "missing"] },
      hadConfig: { $ne: [{ $type: "$liveConfig" }, "missing"] },
      mode: "$voiceMode", config: "$liveConfig",
    } } },
    { $set: {
      voiceMode: { $cond: ["$_liveVoiceV1.hadMode", "$voiceMode", "classic"] },
      liveConfig: { $cond: ["$_liveVoiceV1.hadConfig", "$liveConfig", { $literal: liveConfigSchema.parse({}) }] },
    } },
  ]);
  return assistants.updateMany({ _liveVoiceV1: { $exists: true } }, [
    { $set: {
      voiceMode: { $cond: ["$_liveVoiceV1.hadMode", "$_liveVoiceV1.mode", "$$REMOVE"] },
      liveConfig: { $cond: ["$_liveVoiceV1.hadConfig", "$_liveVoiceV1.config", "$$REMOVE"] },
    } },
    { $unset: "_liveVoiceV1" },
  ]);
}
