import type { Message, Participant } from './room.ts';

export type WakeMode = 'direct' | 'human' | 'all';
export function shouldWake(
  message: Message,
  recipient: Participant,
  parent: Message | undefined,
  mode: WakeMode,
  handoffSender: string | null,
): boolean {
  if (message.kind !== 'message' || message.quiet || message.author.id === recipient.id) return false;
  if (message.replyTo !== undefined) {
    // Keep the thread reference independent from wake mode. A configured
    // sender filter still limits notifications for agent-authored replies.
    const allowed = message.author.kind === 'human' || handoffSender === null ||
      message.author.name.toLowerCase() === handoffSender;
    return allowed && (mode === 'all' || parent?.author.id === recipient.id);
  }
  return mode === 'all' || (mode === 'human' && message.author.kind === 'human');
}
