const STOP_WORDS = new Set([
  "a", "an", "the", "is", "are", "was", "were", "be", "been", "being",
  "have", "has", "had", "do", "does", "did", "will", "would", "shall",
  "should", "can", "could", "may", "might", "must", "to", "of", "in",
  "for", "on", "with", "at", "by", "from", "as", "into", "about", "after",
  "before", "between", "over", "under", "again", "then", "here", "there",
  "when", "where", "why", "how", "all", "any", "both", "each", "few",
  "more", "most", "other", "some", "such", "no", "nor", "not", "only",
  "own", "same", "so", "than", "too", "very", "just", "and", "but", "if",
  "or", "because", "until", "while", "me", "my", "i", "we", "our", "you",
  "your", "it", "its", "this", "that", "these", "those", "please", "hi",
  "hello", "hey", "help", "need", "want", "tell", "know", "get", "what",
]);

const SYNONYMS = {
  refund: ["return", "money", "reimburse", "payout", "credit"],
  return: ["refund", "send", "back", "exchange"],
  damaged: ["defective", "broken", "faulty", "issue"],
  defective: ["damaged", "broken", "faulty", "warranty"],
  broken: ["defective", "damaged", "warranty", "repair"],
  cancel: ["stop", "abort", "refund", "modify"],
  address: ["destination", "redirect", "location", "intercept"],
  shipping: ["delivery", "eta", "carrier", "tracking", "freight"],
  delivery: ["shipping", "eta", "arrive", "tracking"],
  charged: ["billing", "payment", "invoice", "duplicate", "double"],
  double: ["duplicate", "twice", "billing"],
  twice: ["duplicate", "double", "billing"],
  hacked: ["compromised", "unauthorized", "security", "freeze", "2fa"],
  human: ["specialist", "agent", "person", "escalate", "sla"],
  receipt: ["invoice", "vat", "billing", "tax"],
  webhook: ["api", "hmac", "signature", "retry"],
  membership: ["plus", "subscription", "plan", "annual"],
};

// Phrases whose words say little on their own, with the words that matching sections use.
const PHRASE_HINTS = [
  { pattern: /\bhow long\b/i, terms: ["period", "timeline", "window", "duration"] },
  { pattern: /\b(not|isn['’]t|doesn['’]t|aren['’]t)\b.*\bcover/i, terms: ["exclusions", "excluded"] },
];

function stem(word) {
  if (word.length <= 3) return word;
  return word
    .replace(/(ization|ational)$/, "ate")
    .replace(/(fulness|ousness|iveness)$/, "")
    .replace(/(ing|ed|ly|es|s)$/, "");
}

export function tokenize(text, { expand = false } = {}) {
  const cleaned = String(text || "")
    .toLowerCase()
    .replace(/[`*_#>\[\]()]/g, " ")
    .replace(/[^a-z0-9\s-]/g, " ");

  const raw = cleaned
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 && !STOP_WORDS.has(t));

  const tokens = [];
  for (const word of raw) {
    tokens.push(stem(word));
    if (expand && SYNONYMS[word]) {
      for (const syn of SYNONYMS[word]) {
        tokens.push(stem(syn));
      }
    }
  }
  return tokens;
}

export function chunkArticle(article, maxChars = 420) {
  const sections = [];
  const lines = String(article.content || "").split(/\r?\n/);
  let currentSection = article.title;
  let buffer = [];

  const flush = () => {
    const text = buffer.join("\n").trim();
    if (!text) return;
    if (text.length <= maxChars) {
      sections.push({ section: currentSection, text });
    } else {
      const paragraphs = text.split(/\n{2,}/);
      let acc = "";
      for (const p of paragraphs) {
        if (acc && acc.length + p.length + 2 > maxChars) {
          sections.push({ section: currentSection, text: acc.trim() });
          acc = p;
        } else {
          acc = acc ? `${acc}\n\n${p}` : p;
        }
      }
      if (acc.trim()) {
        sections.push({ section: currentSection, text: acc.trim() });
      }
    }
    buffer = [];
  };

  for (const line of lines) {
    const heading = line.match(/^#{1,3}\s+(.+)$/);
    if (heading) {
      flush();
      currentSection = heading[1].trim();
    } else {
      buffer.push(line);
    }
  }
  flush();

  if (sections.length === 0 && article.summary) {
    sections.push({ section: article.title, text: article.summary });
  }

  return sections.map((part, idx) => ({
    chunkId: `${article.id}#${idx}`,
    articleId: article.id,
    title: article.title,
    category: article.category,
    section: part.section,
    text: part.text.replace(/\*\*/g, ""),
    tags: Array.isArray(article.tags) ? article.tags : [],
  }));
}

export class HybridRAGIndex {
  constructor(articles = []) {
    this.chunks = [];
    this.df = new Map();
    this.avgDocLen = 1;
    this.rebuild(articles);
  }

  rebuild(articles = []) {
    this.chunks = [];
    this.df = new Map();
    let totalLen = 0;

    for (const article of articles) {
      const parts = chunkArticle(article);
      for (const part of parts) {
        const indexText = `${part.title} ${part.category} ${part.section} ${part.tags.join(" ")} ${part.text}`;
        const terms = tokenize(indexText, { expand: false });
        const tf = new Map();
        for (const term of terms) {
          tf.set(term, (tf.get(term) || 0) + 1);
        }
        const unique = new Set(terms);
        for (const term of unique) {
          this.df.set(term, (this.df.get(term) || 0) + 1);
        }
        totalLen += terms.length;
        this.chunks.push({
          ...part,
          terms,
          tf,
          len: Math.max(terms.length, 1),
        });
      }
    }

    this.avgDocLen = this.chunks.length > 0 ? totalLen / this.chunks.length : 1;
  }

  idf(term) {
    const n = Math.max(this.chunks.length, 1);
    const df = this.df.get(term) || 0;
    return Math.log(1 + (n - df + 0.5) / (df + 0.5));
  }

  search(query, { category = null, topK = 4, minScore = 0.14 } = {}) {
    if (!query || !this.chunks.length) return [];

    const exactTerms = tokenize(query, { expand: false });
    const expandedTerms = tokenize(query, { expand: true });
    if (expandedTerms.length === 0) return [];

    const qWeights = new Map();
    for (const t of exactTerms) {
      qWeights.set(t, Math.max(qWeights.get(t) || 0, 1.0));
    }
    for (const t of expandedTerms) {
      if (!qWeights.has(t)) qWeights.set(t, 0.45);
    }
    for (const hint of PHRASE_HINTS) {
      if (!hint.pattern.test(query)) continue;
      for (const t of hint.terms.map(stem)) {
        if (!qWeights.has(t)) qWeights.set(t, 0.45);
      }
    }

    const qNorm = Math.sqrt(
      Array.from(qWeights.entries()).reduce(
        (sum, [t, w]) => sum + Math.pow(w * this.idf(t), 2),
        0
      )
    ) || 1;

    const k1 = 1.4;
    const b = 0.72;
    const queryLower = query.toLowerCase();

    const scored = [];
    for (const chunk of this.chunks) {
      if (category && category !== "All" && chunk.category.toLowerCase() !== category.toLowerCase()) {
        continue;
      }

      let bm25 = 0;
      let dot = 0;
      let docNormSq = 0;
      let hits = 0;

      for (const [term, tf] of chunk.tf.entries()) {
        const idfVal = this.idf(term);
        const w = (1 + Math.log(tf)) * idfVal;
        docNormSq += w * w;
        if (qWeights.has(term)) {
          const qw = qWeights.get(term);
          dot += w * (qw * idfVal);
          const denom = tf + k1 * (1 - b + (b * chunk.len) / this.avgDocLen);
          bm25 += idfVal * ((tf * (k1 + 1)) / denom) * qw;
          if (qw >= 1.0) hits += 1;
        }
      }

      const cosine = dot / ((Math.sqrt(docNormSq) || 1) * qNorm);
      const titleBoost =
        chunk.title.toLowerCase().includes(queryLower.slice(0, 18)) ||
        chunk.section.toLowerCase().includes(queryLower.slice(0, 18))
          ? 0.25
          : 0;
      const phraseBoost = chunk.text.toLowerCase().includes(queryLower) ? 0.2 : 0;
      const combined = bm25 * 0.16 + cosine * 0.68 + titleBoost + phraseBoost + Math.min(hits * 0.04, 0.16);

      if (combined >= minScore) {
        scored.push({
          chunkId: chunk.chunkId,
          articleId: chunk.articleId,
          title: chunk.title,
          category: chunk.category,
          section: chunk.section,
          excerpt: chunk.text.slice(0, 320),
          score: Number(Math.min(combined, 0.99).toFixed(2)),
          rank: combined,
        });
      }
    }

    // Sort on the full value: displayed scores stop at 0.99, which would tie the strongest matches.
    scored.sort((a, b) => b.rank - a.rank);

    // Deduplicate overlapping chunks from same section while preserving top passages
    const results = [];
    const seen = new Set();
    for (const { rank, ...item } of scored) {
      const key = `${item.articleId}:${item.section}`;
      if (seen.has(key)) continue;
      seen.add(key);
      results.push(item);
      if (results.length >= topK) break;
    }

    return results;
  }
}
