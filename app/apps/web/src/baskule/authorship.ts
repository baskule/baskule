// baskule: message authorship in shared spaces. The server stamps `author` from
// the signed-in identity; the client names everyone except the reader, like a group chat.
import { useBaskuleMe } from "./session";

export interface MessageAuthor {
  readonly id: string;
  readonly name: string;
}

export function otherAuthor(
  author: MessageAuthor | undefined,
  currentUserId: string | null,
): MessageAuthor | null {
  if (!author) return null;
  return author.id === currentUserId ? null : author;
}

export function useOtherAuthor(author: MessageAuthor | undefined): MessageAuthor | null {
  const me = useBaskuleMe();
  return otherAuthor(author, me?.user.id ?? null);
}

/**
 * Escape is easy to press by accident, so in a shared space it stops only a run the reader
 * started. The Stop button still stops anyone's. Servers without authorship sign nobody in.
 *
 * The starter is the author of the run's own message. The timeline cannot tell: a run started by a
 * notification draws no message, and a long turn may load a steer without its prompt.
 */
export function escapeStopsRun(
  projection: {
    readonly runs: ReadonlyArray<{ readonly id: string; readonly userMessageId: string }>;
    readonly messages: ReadonlyArray<{
      readonly id: string;
      readonly author?: MessageAuthor | undefined;
    }>;
  } | null,
  runId: string | null,
  currentUserId: string | null,
): boolean {
  if (currentUserId === null) return true;
  const run = projection?.runs.find((candidate) => candidate.id === runId);
  if (!run) return false;
  const prompt = projection?.messages.find((message) => message.id === run.userMessageId);
  return prompt?.author?.id === currentUserId;
}
