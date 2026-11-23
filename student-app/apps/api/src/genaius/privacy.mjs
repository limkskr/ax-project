export function reviewSecrets(config) {
  return [config.apiKey, config.genaiusRemoteApiKey, config.noticeStorageSecret, config.noticeWorkerDatabaseUrl,
    config.genaiusReviewToken, config.genaiusReviewWriteKey].filter(Boolean);
}

export function withoutCredentials(text, secrets) {
  for (const secret of secrets) if (secret) text = text.replaceAll(secret, '[인증정보 제외]');
  return text.replace(/\b(?:gsk_|sk-(?:proj-)?)[a-z\d_-]{12,}\b/gi, '[인증정보 제외]')
    .replace(/\bBearer\s+[a-z\d._~+/=-]{12,}/gi, 'Bearer [인증정보 제외]');
}

// Only conversational text reaches a model prompt or contributes to a review history check.
export function privateHistory(messages, secrets) {
  let redacted = false;
  const clean = messages.map(({ role, content }) => {
    const text = withoutCredentials(content, secrets)
      .replace(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/g, '[이메일 제외]')
      .replace(/(?<!\d)01[016789][ .-]?\d{3,4}[ .-]?\d{4}(?!\d)/g, '[전화번호 제외]')
      .replace(/(?<!\d)\d{6}[- ]?[1-4]\d{6}(?!\d)/g, '[개인번호 제외]')
      .replace(/(학번\s*(?:은|는|이|가)?\s*[:=]?\s*)\d{6,12}/g, '$1[학번 제외]')
      .replace(/(?<!\d)\d{8,10}(?=\s*(?:학번|번 학생))/g, '[학번 제외]')
      .replace(/((?:제\s*이름|내\s*이름|성명|학생\s*이름)\s*(?:은|는|이|가|[:=])\s*)[가-힣]{2,5}?(?=(?:입니다|이에요|예요|이고|이고요|[.,\s]|$))/g, '$1[이름 제외]');
    redacted ||= text !== content;
    return { role, content: text };
  });
  return { messages: clean, redacted };
}
