/**
 * Optional external OpenAI-compatible LLM synthesizer.
 * When LLM_API_KEY is not configured (default free deployment), returns null
 * so the grounded deterministic orchestrator handles the reply directly.
 */
export async function synthesizeWithLLM({ question, sources, toolResults, escalated }) {
  const apiKey = process.env.LLM_API_KEY?.trim();
  if (!apiKey) return null;

  const baseUrl = (process.env.LLM_BASE_URL || "https://api.groq.com/openai/v1").replace(/\/+$/, "");
  const model = process.env.LLM_MODEL || "llama-3.3-70b-versatile";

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

    const response = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0.2,
        max_tokens: 550,
        messages: [
          {
            role: "system",
            content:
              "You are SupportPilot, a concise, accurate customer support agent. Answer ONLY from the provided knowledge base passages and tool results. Cite sources inline as [1], [2]. Never invent policies, order statuses, or prices. If escalated, reassure the customer with the ticket ID and SLA target.",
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
