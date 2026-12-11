export interface HybridConversation {
  human(text: string): void;
  pause(cancelDelegation?: boolean): void;
  close(): void;
}
