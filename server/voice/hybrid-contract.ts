export interface HybridConversation {
  human(text: string): void;
  speechStart(): void;
  interrupt(): void;
  pause(cancelDelegation?: boolean): void;
  close(): void;
}
