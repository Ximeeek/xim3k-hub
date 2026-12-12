export function projectMenuScope(
  chatId: string | undefined,
  draftProjectId: string | null,
  conversation?: { conversationId?: string | null; chatProjectId?: string | null } | null,
) {
  const projectId = conversation?.chatProjectId;
  if (!projectId) return null;
  if (chatId === undefined ? projectId !== draftProjectId : chatId !== conversation.conversationId) {
    return null;
  }
  return JSON.stringify([chatId, projectId]);
}
