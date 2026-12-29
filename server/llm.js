/**
 * Optional external OpenAI-compatible LLM synthesizer.
 * Supports LLM_API_KEY (custom base URL), GROQ_API_KEY (Groq free tier),
 * or OPENROUTER_API_KEY (OpenRouter free tier). Returns null when no key
 * is configured so the built-in grounded engine responds with zero API key.
 */
export function resolveLLMConfig(env = process.env) {
  if (env.LLM_API_KEY?.trim()) {
    return {
      provider: "custom",
      apiKey: env.LLM_API_KEY.trim(),
      baseUrl: (env.LLM_BASE_URL || "https://api.groq.com/openai/v1").replace(/\/+$/, ""),
      model: env.LLM_MODEL || "openai/gpt-oss-20b",
    };
  }
  if (env.GROQ_API_KEY?.trim()) {
    return {
      provider: "groq",
      apiKey: env.GROQ_API_KEY.trim(),
      baseUrl: (env.LLM_BASE_URL || "https://api.groq.com/openai/v1").replace(/\/+$/, ""),
      model: env.LLM_MODEL || "openai/gpt-oss-20b",
    };
  }
  if (env.OPENROUTER_API_KEY?.trim()) {
    return {
      provider: "openrouter",
      apiKey: env.OPENROUTER_API_KEY.trim(),
      baseUrl: (env.LLM_BASE_URL || "https://openrouter.ai/api/v1").replace(/\/+$/, ""),
      model: env.LLM_MODEL || "meta-llama/llama-3.3-70b-instruct:free",
    };
  }
  return null;
}

export async function synthesizeWithLLM({ question, sources, toolResults, escalated }) {
  const cfg = resolveLLMConfig();
  if (!cfg) return null;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);

  try {
    const contextBlock = [
      "### Retrieved Knowledge Base Passages",
      sources.length
        ? sources.map((s, i) => `[${i + 1}] ${s.title} — ${s.section}\n${s.excerpt}`).join("\n\n")
        : "No matching knowledge base passages.",
      "",
      "### Tool Execution Results",
      JSON.stringify(toolResults, null, 2),
      escalated ? "\nNote: A human escalation ticket was created." : "",
    ].join("\n");

    const response = await fetch(`${cfg.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cfg.apiKey}`,
      },
      body: JSON.stringify({
        model: cfg.model,
        temperature: 0.2,
        max_tokens: 550,
        messages: [
          {
            role: "system",
            content:
              "You are SupportPilot, a concise, accurate customer support agent. Answer ONLY from the provided knowledge base passages and tool results. Cite sources inline as [1], [2]. Never invent policies, order statuses, or prices. A refund request needs human approval: say a refund was issued only when its status is issued. If escalated, reassure the customer with the ticket ID and SLA target.",
          },
          {
            role: "user",
            content: `Customer question: ${question}\n\n${contextBlock}`,
          },
        ],
      }),
      signal: controller.signal,
    });

    if (!response.ok) return null;
    const data = await response.json();
    const content = data?.choices?.[0]?.message?.content;
    return typeof content === "string" && content.trim() ? content.trim() : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}
