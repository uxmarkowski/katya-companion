export function emptyUserMemory(at, version = 0) {
  return { version, facts: [], messages: [], updatedAt: at, lastAnalyzedMessageId: null, resetIds: [] };
}

const validKey = key => typeof key === 'string' && /^[a-z][a-z0-9._-]{0,79}$/.test(key);
export function validateUserAnalysis(value) {
  if (!value || !Array.isArray(value.upsert) || value.upsert.length > 12 || !Array.isArray(value.forget) ||
      value.forget.length > 50 || typeof value.question !== 'string' || value.question.length > 300) {
    throw new Error('Invalid user-context analysis.');
  }
  const keys = new Set();
  const upsert = value.upsert.map(fact => {
    if (!fact || !validKey(fact.key) || keys.has(fact.key) || typeof fact.value !== 'string' || !fact.value.trim() || fact.value.length > 500) throw new Error('Invalid user fact.');
    keys.add(fact.key);
    return { key: fact.key, value: fact.value.trim() };
  });
  if (value.forget.some(key => !validKey(key))) throw new Error('Invalid forgotten user fact.');
  return { upsert, forget: [...new Set(value.forget)], question: value.question.trim() };
}

export function applyUserAnalysis(memory, analysis, messageId, at) {
  const facts = new Map(memory.facts.map(f => [f.key, f]));
  for (const key of analysis.forget) facts.delete(key);
  for (const fact of analysis.upsert) facts.set(fact.key, { ...fact, sourceMessageId: messageId, updatedAt: at });
  memory.facts = [...facts.values()].sort((a, b) => a.updatedAt - b.updatedAt).slice(-50);
  memory.updatedAt = at;
  memory.lastAnalyzedMessageId = messageId;
}

export function userSnapshot(memory) {
  return { version: memory.version, facts: memory.facts.map(({ key, value }) => ({ key, value })),
    factCount: memory.facts.length, updatedAt: memory.updatedAt, identification: 'ip' };
}

export function followUpQuestion(memory, analysis) {
  if (!memory.facts.length) return 'Расскажи немного о себе — чем ты увлекаешься?';
  return analysis?.question || 'О чём из того, что ты рассказал, тебе хочется поговорить подробнее?';
}
