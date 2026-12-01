package store

import (
	"context"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/cuipengdba/dbsphere/internal/ai"
	"github.com/jackc/pgx/v5"
)

func migrateAIRunbooks(ctx context.Context, tx pgx.Tx) error {
	_, err := tx.Exec(ctx, `CREATE TABLE IF NOT EXISTS ai_runbook_excerpts (
		organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
		topic text NOT NULL CHECK(topic IN ('event','sql','ha','recovery')),
		revision integer NOT NULL CHECK(revision>0),
		title text NOT NULL, excerpt text NOT NULL,
		PRIMARY KEY(organization_id,topic)
	);
	INSERT INTO dbsphere_schema_migrations(version) VALUES(82) ON CONFLICT DO NOTHING`)
	return err
}

func (s *Postgres) AIRunbook(ctx context.Context, organization, topic string) (ai.RunbookReference, error) {
	org, err := requestedOrganization(ctx, organization, "")
	if err != nil || org == "" || ai.ReviewTopics[topic] == "" {
		return ai.RunbookReference{}, ErrAccessInput
	}
	var out ai.RunbookReference
	err = s.pool.QueryRow(ctx, `SELECT title,excerpt,revision FROM ai_runbook_excerpts
		WHERE organization_id=$1 AND topic=$2`, org, topic).Scan(&out.Title, &out.Excerpt, &out.Revision)
	if err == pgx.ErrNoRows {
		err = nil
	}
	return out, err
}

func (s *Postgres) SaveAIRunbook(ctx context.Context, organization, topic string, item ai.RunbookReference) (bool, error) {
	org, err := requestedOrganization(ctx, organization, "")
	item.Title, item.Excerpt = strings.TrimSpace(item.Title), strings.TrimSpace(item.Excerpt)
	if err != nil || org == "" || ai.ReviewTopics[topic] == "" || item.Revision < 0 ||
		utf8.RuneCountInString(item.Title) > 100 || len(item.Excerpt) > 1600 ||
		(item.Title == "") != (item.Excerpt == "") || strings.ContainsFunc(item.Title, unicode.IsControl) ||
		strings.ContainsFunc(item.Excerpt, func(r rune) bool { return unicode.IsControl(r) && r != '\n' && r != '\t' }) {
		return false, ErrAccessInput
	}
	tag, err := s.pool.Exec(ctx, `INSERT INTO ai_runbook_excerpts(organization_id,topic,revision,title,excerpt)
		SELECT $1,$2,1,$4,$5 WHERE $3=0 OR EXISTS(SELECT 1 FROM ai_runbook_excerpts WHERE organization_id=$1 AND topic=$2)
		ON CONFLICT(organization_id,topic) DO UPDATE SET
		title=excluded.title,excerpt=excluded.excerpt,revision=ai_runbook_excerpts.revision+1
		WHERE ai_runbook_excerpts.revision=$3`, org, topic, item.Revision, item.Title, item.Excerpt)
	return tag.RowsAffected() == 1, err
}
