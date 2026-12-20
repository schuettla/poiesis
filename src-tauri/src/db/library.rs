//! The Library page's two lists, artifacts and chats: searched, filtered and read one page
//! at a time, so a long history costs no more to open than a short one.

use rusqlite::types::ToSql;
use rusqlite::{params, params_from_iter, Connection};
use serde::{Deserialize, Serialize};

use super::{Artifact, Db, DbError};

/// What a list carries of an artifact's content: enough to draw its card, never the whole
/// document. A picture or a clip stores a file path there, which is kept as it is. A drawing
/// cut in half draws nothing, so an oversized one is left out.
pub(super) const PREVIEW_CONTENT: &str = "CASE
    WHEN kind IN ('image', 'video') THEN content
    WHEN kind = 'svg' THEN CASE WHEN length(content) <= 200000 THEN content ELSE '' END
    WHEN kind = 'html' THEN substr(content, 1, 120000)
    ELSE substr(content, 1, 2000) END";

/// The most rows one call can ask for.
const MAX_PAGE: u32 = 500;

#[derive(Debug, Clone, Serialize)]
pub struct Page<T> {
    pub items: Vec<T>,
    /// How many match in all, not only on this page.
    pub total: u32,
}

#[derive(Debug, Default, Clone, Deserialize)]
#[serde(default)]
pub struct ArtifactQuery {
    pub search: String,
    /// `image`, `video`, `docs` (everything else), or one kind such as `markdown`.
    pub kind: Option<String>,
    /// Made at or after this time, in ms.
    pub since: Option<i64>,
    /// A project's id, or `none` for artifacts outside every project.
    pub project: Option<String>,
    /// `newest` (default), `oldest` or `title`.
    pub sort: String,
    pub offset: u32,
    pub limit: u32,
}

#[derive(Debug, Default, Clone, Deserialize)]
#[serde(default)]
pub struct SessionQuery {
    pub search: String,
    /// `chats` (default), `helpers` (chats of delegated work) or `all`.
    pub scope: String,
    /// Touched at or after this time, in ms.
    pub since: Option<i64>,
    pub project: Option<String>,
    /// `poiesis`, `persona:<id>` or `team:<slug>`.
    pub leader: Option<String>,
    /// `artifacts` or `files`: only chats that made one.
    pub has: Option<String>,
    /// `recent` (default), `created`, `oldest` or `title`.
    pub sort: String,
    pub offset: u32,
    pub limit: u32,
}

#[derive(Debug, Clone, Serialize)]
pub struct SessionRow {
    pub id: String,
    pub title: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub project_id: Option<String>,
    /// Set for a helper's chat: the chat that started it, and its title.
    pub parent_conversation_id: Option<String>,
    pub parent_title: Option<String>,
    pub leader: String,
    pub messages: u32,
    pub artifacts: u32,
    pub files_changed: u32,
    /// The best matching message, when a search matched one. The words are fenced as
    /// `MessageHit::snippet` fences them.
    pub snippet: Option<String>,
}

/// The `WHERE` of a list, with its parameters in order.
#[derive(Default)]
struct Filter {
    clauses: Vec<String>,
    args: Vec<Box<dyn ToSql>>,
}

impl Filter {
    fn add(&mut self, clause: &str) {
        self.clauses.push(clause.to_string());
    }

    fn bind(&mut self, value: impl ToSql + 'static) {
        self.args.push(Box::new(value));
    }

    fn sql(&self) -> String {
        if self.clauses.is_empty() {
            "1".to_string()
        } else {
            self.clauses.join(" AND ")
        }
    }

    fn count(&self, conn: &Connection, from: &str) -> Result<u32, DbError> {
        let sql = format!("SELECT COUNT(*) FROM {from} WHERE {}", self.sql());
        let n: i64 = conn.query_row(&sql, params_from_iter(self.args.iter()), |r| r.get(0))?;
        Ok(n.max(0) as u32)
    }

    /// `project` against a column holding a project id.
    fn project(&mut self, column: &str, project: Option<&str>) {
        match project {
            Some("none") => self.add(&format!("{column} IS NULL")),
            Some(id) => {
                self.add(&format!("{column} = ?"));
                self.bind(id.to_string());
            }
            None => {}
        }
    }
}

fn terms(search: &str) -> Vec<String> {
    search.split_whitespace().map(str::to_lowercase).collect()
}

fn like(term: &str) -> String {
    let escaped = term.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_");
    format!("%{escaped}%")
}

/// For each term, the ids whose title holds it, as a JSON array. Matched here and not with
/// `LIKE`, which ignores case for ASCII only and would miss "Übersicht" for "übersicht".
fn title_hits(conn: &Connection, table: &str, terms: &[String]) -> Result<Vec<String>, DbError> {
    if terms.is_empty() {
        return Ok(Vec::new());
    }
    let mut stmt = conn.prepare(&format!("SELECT id, title FROM {table}"))?;
    let titles = stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?.to_lowercase())))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(terms
        .iter()
        .map(|term| {
            let ids: Vec<&str> = titles.iter().filter(|(_, t)| t.contains(term.as_str())).map(|(id, _)| id.as_str()).collect();
            serde_json::Value::from(ids).to_string()
        })
        .collect())
}

fn page_bounds(offset: u32, limit: u32) -> String {
    format!("LIMIT {} OFFSET {offset}", limit.clamp(1, MAX_PAGE))
}

impl Db {
    pub fn library_artifacts(&self, q: &ArtifactQuery) -> Result<Page<Artifact>, DbError> {
        let conn = self.conn.lock().unwrap();
        let mut f = Filter::default();
        match q.kind.as_deref() {
            Some("docs") => f.add("a.kind NOT IN ('image', 'video')"),
            Some(kind) => {
                f.add("a.kind = ?");
                f.bind(kind.to_string());
            }
            None => {}
        }
        if let Some(since) = q.since {
            f.add("a.created_at >= ?");
            f.bind(since);
        }
        f.project("c.project_id", q.project.as_deref());
        let words = terms(&q.search);
        for (term, ids) in words.iter().zip(title_hits(&conn, "artifacts", &words)?) {
            // The title, the text of a document, or what a picture was asked for.
            f.add(
                "(a.id IN (SELECT value FROM json_each(?))
                  OR (a.kind NOT IN ('image', 'video') AND a.content LIKE ? ESCAPE '\\')
                  OR (CASE WHEN json_valid(a.meta_json) THEN json_extract(a.meta_json, '$.prompt') END) LIKE ? ESCAPE '\\')",
            );
            f.bind(ids);
            f.bind(like(term));
            f.bind(like(term));
        }

        let from = "artifacts a LEFT JOIN conversations c ON c.id = a.conversation_id";
        let total = f.count(&conn, from)?;
        let order = match q.sort.as_str() {
            "oldest" => "a.created_at ASC, a.id",
            "title" => "a.title COLLATE NOCASE ASC, a.id",
            _ => "a.created_at DESC, a.id",
        };
        // The page's ids are chosen first, so the preview is cut for those rows only.
        let sql = format!(
            "SELECT id, conversation_id, title, kind, {PREVIEW_CONTENT}, created_at, saved_path, meta_json, parent_id, message_id
             FROM artifacts a WHERE id IN (SELECT a.id FROM {from} WHERE {} ORDER BY {order} {})
             ORDER BY {order}",
            f.sql(),
            page_bounds(q.offset, q.limit),
        );
        let mut stmt = conn.prepare(&sql)?;
        let items = stmt
            .query_map(params_from_iter(f.args.iter()), Self::map_artifact)?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(Page { items, total })
    }

    /// `fts` is `search` as a prefix query for the message index, `None` for an empty one.
    pub fn library_sessions(&self, q: &SessionQuery, fts: Option<&str>) -> Result<Page<SessionRow>, DbError> {
        let conn = self.conn.lock().unwrap();
        let mut f = Filter::default();
        // `PRJ-3`: an archived project's chats are hidden with it.
        f.add("(c.project_id IS NULL OR c.project_id NOT IN (SELECT id FROM projects WHERE archived = 1))");
        match q.scope.as_str() {
            "helpers" => f.add("c.parent_conversation_id IS NOT NULL"),
            "all" => {}
            _ => f.add("c.parent_conversation_id IS NULL"),
        }
        if let Some(since) = q.since {
            f.add("c.updated_at >= ?");
            f.bind(since);
        }
        f.project("c.project_id", q.project.as_deref());
        // The same reading of a chat's leader as `leaderOf` in the window.
        let leader = "COALESCE(c.leader, CASE WHEN c.persona_id IS NOT NULL THEN 'persona:' || c.persona_id ELSE 'poiesis' END)";
        if let Some(who) = &q.leader {
            f.add(&format!("{leader} = ?"));
            f.bind(who.clone());
        }
        match q.has.as_deref() {
            Some("artifacts") => f.add("c.id IN (SELECT conversation_id FROM artifacts WHERE conversation_id IS NOT NULL)"),
            Some("files") => f.add("c.id IN (SELECT conversation_id FROM file_trash WHERE undone = 0)"),
            _ => {}
        }
        // Every word in the title, or a message holding every word.
        let words = terms(&q.search);
        if !words.is_empty() {
            let in_title = vec!["c.id IN (SELECT value FROM json_each(?))"; words.len()].join(" AND ");
            let in_text = match fts {
                Some(_) => {
                    " OR c.id IN (SELECT m.conversation_id FROM messages_fts
                                  JOIN messages m ON m.rowid = messages_fts.rowid WHERE messages_fts MATCH ?)"
                }
                None => "",
            };
            f.add(&format!("(({in_title}){in_text})"));
            for ids in title_hits(&conn, "conversations", &words)? {
                f.bind(ids);
            }
            if let Some(fts) = fts {
                f.bind(fts.to_string());
            }
        }

        let from = "conversations c";
        let total = f.count(&conn, from)?;
        let order = match q.sort.as_str() {
            "created" => "c.created_at DESC, c.id",
            "oldest" => "c.created_at ASC, c.id",
            "title" => "c.title COLLATE NOCASE ASC, c.id",
            _ => "c.updated_at DESC, c.id",
        };
        let sql = format!(
            "SELECT c.id, c.title, c.created_at, c.updated_at, c.project_id, c.parent_conversation_id,
                    (SELECT p.title FROM conversations p WHERE p.id = c.parent_conversation_id), {leader}
             FROM {from} WHERE {} ORDER BY {order} {}",
            f.sql(),
            page_bounds(q.offset, q.limit),
        );
        let mut stmt = conn.prepare(&sql)?;
        let mut items = stmt
            .query_map(params_from_iter(f.args.iter()), |r| {
                Ok(SessionRow {
                    id: r.get(0)?,
                    title: r.get(1)?,
                    created_at: r.get(2)?,
                    updated_at: r.get(3)?,
                    project_id: r.get(4)?,
                    parent_conversation_id: r.get(5)?,
                    parent_title: r.get(6)?,
                    leader: r.get(7)?,
                    messages: 0,
                    artifacts: 0,
                    files_changed: 0,
                    snippet: None,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        // Counts and snippets for this page's chats only, one read each.
        let ids = serde_json::Value::from(items.iter().map(|r| r.id.as_str()).collect::<Vec<_>>()).to_string();
        let counts = |table: &str, extra: &str| -> Result<std::collections::HashMap<String, u32>, DbError> {
            let mut stmt = conn.prepare(&format!(
                "SELECT conversation_id, COUNT(*) FROM {table}
                 WHERE conversation_id IN (SELECT value FROM json_each(?1)) {extra} GROUP BY conversation_id"
            ))?;
            let rows = stmt.query_map(params![ids], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?.max(0) as u32)))?;
            Ok(rows.collect::<Result<_, _>>()?)
        };
        let messages = counts("messages", "")?;
        let artifacts = counts("artifacts", "")?;
        let files = counts("file_trash", "AND undone = 0")?;
        let mut snippets = std::collections::HashMap::<String, String>::new();
        if let Some(fts) = fts {
            let mut stmt = conn.prepare(
                "SELECT m.conversation_id, snippet(messages_fts, 0, char(2), char(3), '…', 16)
                 FROM messages_fts JOIN messages m ON m.rowid = messages_fts.rowid
                 WHERE messages_fts MATCH ?1 AND m.conversation_id IN (SELECT value FROM json_each(?2))
                 ORDER BY bm25(messages_fts)",
            )?;
            let mut rows = stmt.query(params![fts, ids])?;
            while snippets.len() < items.len() {
                let Some(row) = rows.next()? else { break };
                snippets.entry(row.get(0)?).or_insert(row.get(1)?);
            }
        }
        for item in &mut items {
            item.messages = messages.get(&item.id).copied().unwrap_or(0);
            item.artifacts = artifacts.get(&item.id).copied().unwrap_or(0);
            item.files_changed = files.get(&item.id).copied().unwrap_or(0);
            item.snippet = snippets.remove(&item.id);
        }
        Ok(Page { items, total })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::NewMessage;

    fn said(db: &Db, conversation: &str, content: &str) {
        db.append_message(
            conversation,
            &NewMessage {
                role: "user".into(),
                content: content.into(),
                model_name: None,
                model_provenance: None,
                steps_json: None,
                attachments: Vec::new(),
            },
        )
        .unwrap();
    }

    fn artifacts(db: &Db, q: ArtifactQuery) -> Page<Artifact> {
        db.library_artifacts(&ArtifactQuery { limit: if q.limit == 0 { 50 } else { q.limit }, ..q }).unwrap()
    }

    fn sessions(db: &Db, q: SessionQuery) -> Page<SessionRow> {
        let fts = (!q.search.is_empty()).then(|| format!("\"{}\"*", q.search));
        db.library_sessions(&SessionQuery { limit: 50, ..q }, fts.as_deref()).unwrap()
    }

    #[test]
    fn artifacts_come_a_page_at_a_time_with_the_full_count() {
        let db = Db::open_in_memory().unwrap();
        for i in 0..5 {
            db.add_artifact(None, &format!("Note {i}"), "markdown", "# hi", None).unwrap();
        }
        let first = artifacts(&db, ArtifactQuery { sort: "title".into(), limit: 2, ..Default::default() });
        assert_eq!(first.total, 5);
        assert_eq!(first.items.iter().map(|a| a.title.as_str()).collect::<Vec<_>>(), ["Note 0", "Note 1"]);
        let last = artifacts(&db, ArtifactQuery { sort: "title".into(), limit: 2, offset: 4, ..Default::default() });
        assert_eq!(last.items.len(), 1);
    }

    #[test]
    fn a_list_carries_a_preview_of_a_document_and_the_path_of_a_picture() {
        let db = Db::open_in_memory().unwrap();
        db.add_artifact(None, "Long", "markdown", &"a".repeat(9000), None).unwrap();
        let path = format!(r"C:\m\{}.png", "p".repeat(3000));
        db.add_artifact(None, "Fox", "image", &path, None).unwrap();
        let docs = artifacts(&db, ArtifactQuery { kind: Some("docs".into()), ..Default::default() });
        assert_eq!(docs.items[0].content.len(), 2000);
        let images = artifacts(&db, ArtifactQuery { kind: Some("image".into()), ..Default::default() });
        assert_eq!(images.items[0].content, path);
        assert!(db.list_all_artifacts().unwrap().iter().all(|a| a.content.len() <= path.len()));
    }

    #[test]
    fn artifact_search_reads_title_and_text_and_takes_wildcards_literally() {
        let db = Db::open_in_memory().unwrap();
        db.add_artifact(None, "Übersicht", "markdown", "budget for 100% of it", None).unwrap();
        db.add_artifact(None, "Other", "code", "nothing here", None).unwrap();
        let found = |s: &str| artifacts(&db, ArtifactQuery { search: s.into(), ..Default::default() }).total;
        assert_eq!(found("übersicht"), 1);
        assert_eq!(found("BUDGET übersicht"), 1);
        assert_eq!(found("100%"), 1);
        assert_eq!(found("%"), 1);
        assert_eq!(found("budget nothing"), 0);
    }

    #[test]
    fn chats_are_searched_by_title_and_message_and_say_what_they_hold() {
        let db = Db::open_in_memory().unwrap();
        let a = db.create_conversation("Garden plan", None, false).unwrap();
        let b = db.create_conversation("Misc", None, false).unwrap();
        said(&db, &b.id, "which tomatoes grow in shade?");
        db.add_artifact(Some(&b.id), "List", "markdown", "- one", None).unwrap();

        let by_title = sessions(&db, SessionQuery { search: "garden".into(), ..Default::default() });
        assert_eq!(by_title.items.len(), 1);
        assert_eq!(by_title.items[0].id, a.id);

        let by_text = sessions(&db, SessionQuery { search: "tomato".into(), ..Default::default() });
        assert_eq!(by_text.total, 1);
        let row = &by_text.items[0];
        assert_eq!((row.messages, row.artifacts), (1, 1));
        assert!(row.snippet.as_deref().unwrap().contains("\u{2}tomatoes\u{3}"));

        let with_artifacts = sessions(&db, SessionQuery { has: Some("artifacts".into()), ..Default::default() });
        assert_eq!(with_artifacts.total, 1);
        let led = sessions(&db, SessionQuery { leader: Some("persona:none".into()), ..Default::default() });
        assert_eq!(led.total, 0);
        let poiesis = sessions(&db, SessionQuery { leader: Some("poiesis".into()), sort: "title".into(), ..Default::default() });
        assert_eq!(poiesis.items[0].title, "Garden plan");
    }
}
