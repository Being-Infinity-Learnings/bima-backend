import { findMatchingTag, tagDirectory, validTagName } from "./questionTags.js";
import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowDownAZ, ChevronDown, ChevronLeft, ChevronRight, Search, SlidersHorizontal, X, Check, Pencil, Plus, Tag, Trash2, Upload } from "lucide-react";
import { questionApi } from "../../services/api.service.js";
import { Modal, Spinner } from "../../components/ui/index.jsx";
import "./QuestionTags.css";

export function useTags() {
  const [tags, setTags] = useState(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    questionApi.tags()
      .then(data => { if (active) setTags(data); })
      .catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [attempt]);
  function retry() {
    setFailed(false);
    setAttempt(n => n + 1);
  }
  return { tags, setTags, failed, retry };
}

function LoadError({ retry }) {
  return <div className="tag-row tag-error" role="alert">
    Couldn’t load tags.
    <button type="button" className="tag-link" onClick={retry}>Retry</button>
  </div>;
}

export function Tags({ tags, onOpenQuestion }) {
  const all = tags ?? [];
  const visible = onOpenQuestion ? all.slice(0, 2) : all;
  const hidden = all.length - visible.length;

  return (
    <div className="tag-pills">
      <div className={onOpenQuestion ? "tag-preview" : "tag-collection"}>
        {!visible.length && <span className="tag-empty">No tags</span>}
        {visible.map(tag => <span key={tag.id} title={tag.name}>{tag.name}</span>)}
        {hidden > 0 && (
          <button
            type="button"
            className="tag-overflow"
            aria-haspopup="dialog"
            aria-label={`Open question to view ${hidden} more tags`}
            onClick={event => {
              event.stopPropagation();
              onOpenQuestion();
            }}
          >
            +{hidden}
          </button>
        )}
      </div>
    </div>
  );
}

function TagChoices({ tags, ids, onChange }) {
  const [search, setSearch] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [hasOverflow, setHasOverflow] = useState(false);
  const listRef = useRef(null);

  const query = search.trim().toLowerCase();
  const filtered = query
    ? tags.filter((t) => t.name.toLowerCase().includes(query))
    : tags;

  useEffect(() => {
    const el = listRef.current;
    if (!el || expanded || query) return;
    setHasOverflow(el.scrollHeight > el.clientHeight + 2);
  }, [filtered.length, expanded, query]);

  return (
    <div className="tag-stack tag-choices">
      <div className="tag-choices-search">
        <Search size={14} aria-hidden="true" />
        <input
          type="search"
          placeholder="Search tags…"
          aria-label="Search tags"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        {search && (
          <button
            type="button"
            className="tag-search-clear"
            aria-label="Clear tag search"
            onClick={() => setSearch("")}
          >
            <X size={13} />
          </button>
        )}
      </div>

      {filtered.length === 0 ? (
        <span className="tag-note">No matching tags.</span>
      ) : (
        <>
          <div
            ref={listRef}
            className="tag-row tag-choices-list"
            data-expanded={expanded || Boolean(query)}
          >
            {filtered.map(({ id, name }) => {
              const selected = ids.includes(id);
              return (
                <button
                  key={id}
                  type="button"
                  className="tag-pill"
                  aria-pressed={selected}
                  onClick={() =>
                    onChange(
                      selected
                        ? ids.filter((item) => item !== id)
                        : [...ids, id],
                    )
                  }
                >
                  <Check size={14} strokeWidth={3} aria-hidden="true" />
                  <span>{name}</span>
                </button>
              );
            })}
          </div>

          {!query && hasOverflow && (
            <button
              type="button"
              className="tag-link tag-expand-btn"
              onClick={() => setExpanded((prev) => !prev)}
            >
              {expanded ? "Show less" : "Show more"}
            </button>
          )}
        </>
      )}
    </div>
  );
}

export function TagAssignment({ ids, onChange }) {
  const { tags, failed, retry } = useTags();
  const [open, setOpen] = useState(false);
  const selected = tags?.filter(tag => ids.includes(tag.id)) ?? [];

  return (
    <div className="question-tags tag-assignment">
      <div className="tag-row">
        <Tag size={15} color="#b5e82c" />
        <strong>Tags</strong>
        <span className="tag-muted" aria-live="polite">
          {ids.length ? `${ids.length} selected` : "Optional"}
        </span>
        {!!tags?.length && (
          <button type="button" className="assignment-toggle" aria-expanded={open}
            onClick={() => setOpen(!open)}>
            {open ? "Done" : ids.length ? "Edit tags" : "Add tags"}
            <ChevronDown size={15} />
          </button>
        )}
      </div>
      {failed ? <LoadError retry={retry} /> : !tags ? <Spinner /> : !tags.length ? (
        <p className="tag-note">No tags yet. Admins can add them in Question Bank → Manage tags.</p>
      ) : open ? (
        <div className="assignment-panel tag-stack">
          <div className="tag-row tag-between">
            <span className="tag-note">Select one or more tags</span>
            {!!ids.length && <button type="button" className="tag-link" onClick={() => onChange([])}>Clear all</button>}
          </div>
          <TagChoices tags={tags} ids={ids} onChange={onChange} />
        </div>
      ) : selected.length > 0 && (
        <div className="tag-row assignment-summary">
          {selected.slice(0, 3).map(({ id, name }) => (
            <button key={id} type="button" className="tag-pill" aria-label={`Remove ${name}`}
              onClick={() => onChange(ids.filter(item => item !== id))}>
              <span title={name}>{name}</span><X size={13} />
            </button>
          ))}
          {selected.length > 3 && (
            <button type="button" className="tag-link" onClick={() => setOpen(true)}>
              +{selected.length - 3} more
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function BankToolbar({
  questions, count, search, onSearch, value, onChange, onCreate, onUpload, onManage,
  createLabel = "New question",
}) {
  const [expanded, setExpanded] = useState(false);
  const { ids = [], all = false, sort = "" } = value;
  const tags = useMemo(() => {
    const unique = new Map();
    for (const question of questions) {
      for (const tag of question.tags ?? []) unique.set(tag.id, tag);
    }
    return [...unique.values()].sort((a, b) => a.name.localeCompare(b.name));
  }, [questions]);
  const change = patch => onChange({ ...value, ...patch });
  function reset() {
    onSearch("");
    onChange({});
    setExpanded(false);
  }

  return (
    <section className="question-tags bank-toolbar" aria-label="Question bank controls">
      {onCreate && (
        <div className="bank-actions">
          <div className="bank-heading">
            <strong>Question bank</strong>
            {onManage && <button type="button" className="tag-link" onClick={onManage}>
              <Tag size={14} /> Manage tags
            </button>}
          </div>
          <button type="button" onClick={onUpload}><Upload size={16} /> Bulk upload questions</button>
          <button type="button" className="tag-primary" onClick={onCreate}>
            <Plus size={17} /> {createLabel}
          </button>
        </div>
      )}
      <div className="bank-tools">
        <label className="bank-search">
          <Search size={17} />
          <input type="search" aria-label="Search questions" placeholder="Search questions…"
            value={search} onChange={e => onSearch(e.target.value)} />
        </label>
        <button type="button" className="bank-toggle" aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}>
          <SlidersHorizontal size={16} /> Tags
          {!!ids.length && <b>{ids.length}</b>}
          <ChevronDown size={14} style={{ transform: expanded ? "rotate(180deg)" : undefined }} />
        </button>
        <label className="bank-sort">
          <ArrowDownAZ size={16} />
          <select aria-label="Sort questions" value={sort} onChange={e => change({ sort: e.target.value })}>
            <option value="">Newest first</option>
            <option value="tags">Tags A–Z</option>
            <option value="text">Question A–Z</option>
          </select>
          <ChevronDown size={14} />
        </label>
      </div>
      {expanded && (
        <div className="bank-panel tag-stack">
          <div className="tag-row tag-between">
            <strong>Filter by tag</strong>
          </div>
          {tags.length ? (
            <TagChoices tags={tags} ids={ids} onChange={ids => change({ ids })} />
          ) : (
            <span className="tag-note">No tags assigned to questions yet.</span>
          )}
        </div>
      )}
      <div className="tag-row bank-summary">
        <span role="status">{count} of {questions.length} {questions.length === 1 ? "question" : "questions"}</span>
        {!expanded && tags.filter(t => ids.includes(t.id)).map(t => (
          <button key={t.id} type="button" className="tag-pill bank-active"
            aria-label={`Remove filter ${t.name}`} onClick={() => change({ ids: ids.filter(id => id !== t.id) })}>
            <span>{t.name}</span><X size={13} />
          </button>
        ))}
        {ids.length > 1 && (
          <div className="bank-match" role="group" aria-label="Tag matching">
            {[false, true].map(mode => (
              <button key={String(mode)} type="button" aria-pressed={all === mode}
                onClick={() => change({ all: mode })}>{mode ? "Match all" : "Match any"}</button>
            ))}
          </div>
        )}
        {(!!ids.length || search || sort) &&
          <button className="tag-link" type="button" onClick={reset}>Reset</button>}
      </div>
    </section>
  );
}

export function TagManager({ questions, onClose, onChange }) {
  const { tags, setTags, failed, retry } = useTags();
  const input = useRef(null);
  const [error, setError] = useState("");
  const [name, setName] = useState("");
  const [editing, setEditing] = useState(null);
  const [busy, setBusy] = useState(false);
  const [page, setPage] = useState(1);
  const [savedId, setSavedId] = useState(null);
  const savedRow = useRef(null);
  const duplicate = findMatchingTag(tags ?? [], name, editing);
  const valid = validTagName(name);
  const canSave = Boolean(tags && !busy && valid && !duplicate);
  const { items, current, pages } = tagDirectory(tags ?? [], page);
  const usage = useMemo(() => {
    const counts = new Map();
    for (const question of questions) {
      for (const tag of question.tags ?? []) {
        counts.set(tag.id, (counts.get(tag.id) ?? 0) + 1);
      }
    }
    return counts;
  }, [questions]);

  useEffect(() => {
    savedRow.current?.scrollIntoView({ block: "nearest" });
  }, [savedId, current]);

  function edit(tag) {
    setEditing(tag?.id ?? null);
    setName(tag?.name ?? "");
    setSavedId(null);
    setError("");
    input.current?.focus();
  }

  async function save(remove) {
    if (busy || (!remove && !canSave)) return;
    if (remove && !window.confirm('Delete "' + remove.name + '" and remove it from every question?')) return;
    setBusy(true);
    try {
      if (remove) {
        await questionApi.deleteTag(remove.id);
        const remaining = tags.filter(t => t.id !== remove.id);
        setTags(remaining);
        setPage(tagDirectory(remaining, current).current);
        if (editing === remove.id) edit(null);
        setError("");
      } else {
        const tag = await questionApi.saveTag(editing, name);
        const updated = [...tags.filter(t => t.id !== editing), tag];
        setTags(updated);
        setPage(tagDirectory(updated, current, tag.id).current);
        edit(null);
        setSavedId(tag.id);
      }
      onChange();
    } catch (err) {
      setError(err.message || "Could not save changes.");
    } finally {
      setBusy(false);
    }
  }
  return <Modal open onClose={onClose} title="Manage question tags" width={740}>
    <div className="question-tags tag-manager">
      <div className="tag-stack">
        <p className="tag-note">Renaming or deleting a tag updates every question that uses it.</p>
        <form className="tag-stack" onSubmit={e => { e.preventDefault(); save(); }}>
          <label htmlFor="question-tag-name"><strong>{editing ? "Rename tag" : "New tag"}</strong></label>
          <div className="tag-row">
            <input id="question-tag-name" ref={input} className="tag-control" placeholder="web-development" autoCapitalize="none" spellCheck={false}
              aria-invalid={!!duplicate || (!!name && !valid)} aria-describedby={duplicate ? "tag-duplicate" : "tag-format"}
              readOnly={busy} maxLength={60} value={name} onChange={e => { setName(e.target.value); setError(""); }} />
            <button className="tag-primary" disabled={!canSave}>
              {editing ? "Save changes" : <><Plus size={15} /> Add tag</>}
            </button>
            {editing && <button type="button" disabled={busy} onClick={() => edit(null)}>Cancel</button>}
          </div>
          {!duplicate && (
            <p id="tag-format" className={name && !valid ? "tag-error" : "tag-muted"}>
              Use lowercase letters and digits with single hyphens between words, like web-development.
            </p>
          )}
          {duplicate && (
            <p id="tag-duplicate" className="tag-error" role="status">
              “{duplicate.name}” already exists. Choose a different name.
            </p>
          )}
          {error && <p className="tag-error" role="alert">{error}</p>}
        </form>
        {failed ? <LoadError retry={retry} /> : !tags ? <Spinner /> : <>
          <div className="tag-row tag-between tag-directory-heading">
            <strong>All tags <span className="tag-total">{tags.length}</span></strong>
            {pages > 1 && (
              <nav className="tag-row" aria-label="Tag pages">
                <button aria-label="Previous tag page" disabled={busy || current === 1}
                  onClick={() => setPage(current - 1)}><ChevronLeft size={16} /></button>
                <span className="tag-note" aria-live="polite">Page {current} of {pages}</span>
                <button aria-label="Next tag page" disabled={busy || current === pages}
                  onClick={() => setPage(current + 1)}><ChevronRight size={16} /></button>
              </nav>
            )}
          </div>
          {!tags.length && <p className="tag-note">Add your first tag above.</p>}
          <ul key={current} className="tag-list" data-paginated={pages > 1}>
            {items.map(tag => {
              const count = usage.get(tag.id) ?? 0;
              return (
                <li key={tag.id} ref={tag.id === savedId ? savedRow : null} className="tag-item" data-active={tag.id === (editing ?? savedId)}>
                  <Tag size={15} aria-hidden="true" />
                  <div className="tag-name">
                    <strong>{tag.name}</strong>
                    <span className="tag-muted">{count} {count === 1 ? "question" : "questions"}</span>
                  </div>
                  <button disabled={busy} aria-label={`Rename ${tag.name}`} title="Rename tag"
                    onClick={() => edit(tag)}><Pencil size={15} /></button>
                  <button className="tag-delete" disabled={busy} aria-label={`Delete ${tag.name}`}
                    title="Delete tag" onClick={() => save(tag)}><Trash2 size={15} /></button>
                </li>
              );
            })}
          </ul>
        </>}
      </div>
    </div>
  </Modal>;
}
