// thread/items/list returns entries in the requested descending order. Only
// the two user-visible message types can contribute to glasses history.
const internal = /<(?:environment_context|permissions instructions|INSTRUCTIONS|send_user_message_question_reply|subagent_notification|turn_aborted|app[_-]context|system-reminder|tool_response|developer_message|collaboration_mode|multi_agent_role|available_tools|send_user_message_question)(?:[\s>])|^\s*# AGENTS\.md instructions for /i;
const validId = id => typeof id === 'string' && id.length > 0 && id.length <= 256;
const unavailable = () => new Error('The official Mac conversation could not be verified.');

function publicMessage(entry) {
  const { turnId, item } = entry;
  if (entry.outputDeferred || !validId(turnId) || !validId(item?.id) || item.delivery != null ||
      (item.questions != null && (!Array.isArray(item.questions) || item.questions.length))) return null;
  let text;
  if (item.type === 'userMessage' && Array.isArray(item.content) && item.content.length &&
      item.content.every(part => part?.type === 'text' && typeof part.text === 'string')) {
    text = item.content.map(part => part.text).join('\n');
  } else if (item.type === 'agentMessage' && typeof item.text === 'string' &&
      (item.moderation == null || (item.moderation.moderated === false && item.moderation.display == null)) &&
      [null, undefined, 'commentary', 'partial_answer', 'final_answer'].includes(item.phase)) {
    text = item.text;
  } else return null;
  if (!text.trim() || Buffer.byteLength(text) > 96 * 1024 || internal.test(text)) return null;
  return { role: item.type === 'userMessage' ? 'user' : 'assistant', text,
    turnId, itemId: item.id, phase: item.type === 'agentMessage' ? item.phase ?? null : null };
}

export function projectOfficialChat(entries, limit, clientUserMessageId) {
  if (!Array.isArray(entries) || entries.length > 512 || !Number.isSafeInteger(limit) || limit < 1 || limit > 10) throw unavailable();
  const messages = new Map();
  let receipt = null;
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') throw unavailable();
    const row = publicMessage(entry);
    if (!row) continue;
    if (clientUserMessageId && row.role === 'user' && entry.item.clientId === clientUserMessageId) {
      if (receipt && (receipt.turnId !== row.turnId || receipt.itemId !== row.itemId)) throw unavailable();
      receipt = { clientUserMessageId, turnId: row.turnId, itemId: row.itemId };
    }
    const key = JSON.stringify([row.turnId, row.itemId]);
    const prior = messages.get(key);
    if (prior && (prior.text !== row.text || prior.role !== row.role || prior.phase !== row.phase)) throw unavailable();
    messages.set(key, row);
  }
  return { rows: [...messages.values()].slice(0, limit).reverse(), receipt };
}
