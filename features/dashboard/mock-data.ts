export interface OverviewCall {
  id: string;
  contact: string;
  assistant: string;
  outcome: string;
  duration: number;
}

export interface OverviewData {
  metrics: readonly { name: string; value: string; context: string }[];
  volume: readonly { day: string; calls: number }[];
  activity: readonly { title: string; time: string; icon: "phone" | "video" | "wave" }[];
  calls: readonly OverviewCall[];
}

export const mockOverview: OverviewData = {
  metrics: [
    { name: "Total calls", value: "1,284", context: "Past 7 days" },
    { name: "Answer rate", value: "87.6%", context: "Of outbound calls" },
    { name: "Avg. duration", value: "2m 34s", context: "Connected calls" },
    { name: "Active assistants", value: "6", context: "In this workspace" },
  ],
  volume: [
    { day: "Mon", calls: 132 }, { day: "Tue", calls: 164 }, { day: "Wed", calls: 155 },
    { day: "Thu", calls: 204 }, { day: "Fri", calls: 190 }, { day: "Sat", calls: 211 }, { day: "Sun", calls: 228 },
  ],
  activity: [
    { title: "Support assistant completed a call", time: "12 min ago", icon: "phone" },
    { title: "An onboarding meeting ended", time: "45 min ago", icon: "video" },
    { title: "Reception assistant was updated", time: "2 hr ago", icon: "wave" },
  ],
  calls: [
    { id: "C-1042", contact: "Alex Morgan", assistant: "Support", outcome: "Completed", duration: 214 },
    { id: "C-1041", contact: "Jordan Lee", assistant: "Reception", outcome: "Missed", duration: 0 },
    { id: "C-1040", contact: "Sam Rivera", assistant: "Onboarding", outcome: "Completed", duration: 156 },
    { id: "C-1039", contact: "Casey Patel", assistant: "Support", outcome: "Voicemail", duration: 34 },
    { id: "C-1038", contact: "Taylor Kim", assistant: "Reception", outcome: "Completed", duration: 102 },
    { id: "C-1037", contact: "Riley Chen", assistant: "Support", outcome: "Completed", duration: 286 },
    { id: "C-1036", contact: "Drew Wilson", assistant: "Onboarding", outcome: "Missed", duration: 0 },
    { id: "C-1035", contact: "Avery Stone", assistant: "Reception", outcome: "Completed", duration: 192 },
    { id: "C-1034", contact: "Robin Shaw", assistant: "Support", outcome: "Voicemail", duration: 29 },
  ],
};
