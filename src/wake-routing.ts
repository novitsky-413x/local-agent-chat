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
    // Replies never become broadcasts. A reply to Human cannot wake another agent.
    return parent?.author.id === recipient.id &&
      (message.author.kind === 'human' || handoffSender === null || message.author.name.toLowerCase() === handoffSender);
  }
  return mode === 'all' || (mode === 'human' && message.author.kind === 'human');
}
