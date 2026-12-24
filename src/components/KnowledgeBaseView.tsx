import React, { useMemo, useState } from "react";
import { BookOpen, Plus, Search, Trash2, X } from "lucide-react";
import type { KnowledgeArticle } from "../types";
import { MarkdownText } from "./MarkdownText";

const CATEGORIES = ["All", "Shipping", "Returns", "Billing", "Account", "Technical", "Security"] as const;

interface KnowledgeBaseViewProps {
  articles: KnowledgeArticle[];
  onCreateArticle: (payload: {
    title: string;
    category: KnowledgeArticle["category"];
    summary: string;
    content: string;
    tags: string[];
  }) => Promise<void>;
  onDeleteArticle: (id: string) => Promise<void>;
  isSignedIn: boolean;
}

export const KnowledgeBaseView: React.FC<KnowledgeBaseViewProps> = ({
  articles,
  onCreateArticle,
  onDeleteArticle,
  isSignedIn,
}) => {
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<string>("All");
  const [selectedId, setSelectedId] = useState<string | null>(articles[0]?.id || null);
  const [showAdd, setShowAdd] = useState(false);

  const [title, setTitle] = useState("");
  const [newCategory, setNewCategory] = useState<KnowledgeArticle["category"]>("Shipping");
  const [summary, setSummary] = useState("");
  const [content, setContent] = useState("");
  const [tagsRaw, setTagsRaw] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return articles.filter((a) => {
      if (category !== "All" && a.category !== category) return false;
      if (!q) return true;
      return `${a.title} ${a.summary} ${a.content} ${(a.tags || []).join(" ")}`.toLowerCase().includes(q);
    });
  }, [articles, query, category]);

  const activeArticle = filtered.find((a) => a.id === selectedId) || filtered[0] || null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    if (title.trim().length < 3 || content.trim().length < 10) {
      setFormError("Please enter a title (3+ chars) and content (10+ chars).");
      return;
    }
    setSubmitting(true);
    try {
      await onCreateArticle({
        title: title.trim(),
        category: newCategory,
        summary: summary.trim(),
        content: content.trim(),
        tags: tagsRaw
          .split(",")
          .map((t) => t.trim())
          .filter(Boolean),
      });
      setTitle("");
      setSummary("");
      setContent("");
      setTagsRaw("");
      setShowAdd(false);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Could not save article.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section className="panel-shell kb-shell">
      <div className="view-header">
        <div>
          <h2>Knowledge Base</h2>
          <p className="muted-text">
            Documentation indexed for instant answers and citations ({articles.length} articles).
          </p>
        </div>
        <button type="button" className="btn-primary" onClick={() => setShowAdd(true)}>
          <Plus size={15} /> Add Article
        </button>
      </div>

      <div className="kb-controls">
        <div className="search-input-wrap">
          <Search size={15} />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search policies, shipping rates, warranty, webhooks..."
            aria-label="Search knowledge base"
          />
        </div>
        <div className="pill-row" role="tablist" aria-label="Filter articles by category">
          {CATEGORIES.map((cat) => (
            <button
              key={cat}
              type="button"
              role="tab"
              aria-selected={category === cat}
              className={`filter-pill ${category === cat ? "active" : ""}`}
              onClick={() => setCategory(cat)}
            >
              {cat}
            </button>
          ))}
        </div>
      </div>

      <div className="kb-grid">
        <div className="kb-list">
          {filtered.length === 0 ? (
            <div className="empty-card">
              <BookOpen size={22} />
              <p>No matching articles found.</p>
            </div>
          ) : (
            filtered.map((article) => (
              <button
                key={article.id}
                type="button"
                className={`kb-card ${activeArticle?.id === article.id ? "active" : ""}`}
                onClick={() => setSelectedId(article.id)}
              >
                <div className="kb-card-top">
                  <span className="badge badge-sky">{article.category}</span>
                  {!article.isSeed && <span className="badge badge-emerald">Custom</span>}
                </div>
                <h3>{article.title}</h3>
                <p>{article.summary}</p>
              </button>
            ))
          )}
        </div>

        <div className="kb-reader">
          {activeArticle ? (
            <>
              <div className="kb-reader-head">
                <div>
                  <span className="badge badge-sky">{activeArticle.category}</span>
                  <h3>{activeArticle.title}</h3>
                  <p className="muted-text">{activeArticle.summary}</p>
                </div>
                {!activeArticle.isSeed && (
                  <button
                    type="button"
                    className="btn-ghost danger-text"
                    onClick={() => onDeleteArticle(activeArticle.id)}
                    aria-label="Delete custom article"
                  >
                    <Trash2 size={15} /> Delete
                  </button>
                )}
              </div>
              <div className="kb-reader-body">
                <MarkdownText text={activeArticle.content} />
              </div>
              {activeArticle.tags.length > 0 && (
                <div className="tag-row">
                  {activeArticle.tags.map((t) => (
                    <span key={t} className="tag-chip">
                      #{t}
                    </span>
                  ))}
                </div>
              )}
            </>
          ) : (
            <div className="empty-card">Select an article to read.</div>
          )}
        </div>
      </div>

      {showAdd && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Add knowledge base article">
          <div className="modal-card">
            <div className="modal-head">
              <h3>New Documentation Article</h3>
              <button type="button" className="icon-btn" onClick={() => setShowAdd(false)} aria-label="Close">
                <X size={18} />
              </button>
            </div>
            {!isSignedIn && (
              <p className="hint-banner">
                Sign in with Google to save custom articles to your workspace across sessions. Unauthenticated articles
                stay active for this live session.
              </p>
            )}
            <form onSubmit={handleSubmit} className="form-stack">
              <label>
                <span>Title</span>
                <input
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="e.g. Holiday Return Extension"
                  maxLength={180}
                  required
                />
              </label>
              <label>
                <span>Category</span>
                <select
                  value={newCategory}
                  onChange={(e) => setNewCategory(e.target.value as KnowledgeArticle["category"])}
                >
                  {CATEGORIES.filter((c) => c !== "All").map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                <span>Short Summary</span>
                <input
                  value={summary}
                  onChange={(e) => setSummary(e.target.value)}
                  placeholder="One-line overview shown in search results"
                  maxLength={400}
                />
              </label>
              <label>
                <span>Article Content (Markdown headings supported)</span>
                <textarea
                  value={content}
                  onChange={(e) => setContent(e.target.value)}
                  rows={7}
                  placeholder={"## Holiday Policy\nOrders placed in December can be returned until January 31..."}
                  maxLength={12000}
                  required
                />
              </label>
              <label>
                <span>Tags (comma-separated)</span>
                <input
                  value={tagsRaw}
                  onChange={(e) => setTagsRaw(e.target.value)}
                  placeholder="holiday, returns, december"
                />
              </label>
              {formError && <p className="form-error">{formError}</p>}
              <div className="modal-actions">
                <button type="button" className="btn-ghost" onClick={() => setShowAdd(false)}>
                  Cancel
                </button>
                <button type="submit" className="btn-primary" disabled={submitting}>
                  {submitting ? "Indexing..." : "Save & Index"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </section>
  );
};
