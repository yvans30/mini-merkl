package main

import (
	"context"
	"database/sql"
	"fmt"
	"strings"

	_ "modernc.org/sqlite" // pure-Go SQLite driver: no cgo, registers itself as "sqlite"
)

// Same schema as src/indexer/indexer.ts: the TS indexer and this fetcher share one database file.
const schema = `
CREATE TABLE IF NOT EXISTS transfers (
  chain_id     INTEGER NOT NULL,
  block_number INTEGER NOT NULL,
  block_hash   TEXT    NOT NULL,
  tx_hash      TEXT    NOT NULL,
  log_index    INTEGER NOT NULL,
  token        TEXT    NOT NULL,
  from_addr    TEXT    NOT NULL,
  to_addr      TEXT    NOT NULL,
  value        TEXT    NOT NULL,
  timestamp    INTEGER NOT NULL,
  PRIMARY KEY (chain_id, tx_hash, log_index)
);
CREATE INDEX IF NOT EXISTS transfers_block ON transfers (chain_id, block_number);
CREATE TABLE IF NOT EXISTS blocks (
  chain_id     INTEGER NOT NULL,
  block_number INTEGER NOT NULL,
  block_hash   TEXT    NOT NULL,
  parent_hash  TEXT    NOT NULL,
  PRIMARY KEY (chain_id, block_number)
);
CREATE TABLE IF NOT EXISTS cursor (
  chain_id   INTEGER PRIMARY KEY,
  last_block INTEGER NOT NULL
);
`

type Store struct {
	db *sql.DB
	// afterWrite is called after each committed chunk (tests use it to observe the commit order).
	afterWrite func(Chunk)
}

func OpenStore(path string) (*Store, error) {
	dsn := path
	if path != ":memory:" {
		dsn = "file:" + path + "?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)"
	}
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	// One connection: SQLite has a single writer anyway, and an in-memory DB exists per connection.
	db.SetMaxOpenConns(1)
	if _, err := db.Exec(schema); err != nil {
		db.Close()
		return nil, fmt.Errorf("create schema: %w", err)
	}
	return &Store{db: db}, nil
}

func (s *Store) Close() error { return s.db.Close() }

// Cursor returns the last fully indexed block, if any.
func (s *Store) Cursor(chainID int64) (uint64, bool, error) {
	var last int64
	err := s.db.QueryRow("SELECT last_block FROM cursor WHERE chain_id = ?", chainID).Scan(&last)
	if err == sql.ErrNoRows {
		return 0, false, nil
	}
	if err != nil {
		return 0, false, err
	}
	return uint64(last), true, nil
}

// WriteChunk stores one fetched range. Same guarantees as the TS indexer: INSERT OR IGNORE on the
// log's natural key (idempotent) and the cursor moves in the SAME transaction as the rows.
func (s *Store) WriteChunk(ctx context.Context, chainID int64, token string, f *Fetched, reorgDepth uint64) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback() // no-op after a successful Commit

	for _, t := range f.Transfers {
		ts := t.Timestamp // from the log itself when the node provides it, else from the block we fetched
		if ts == 0 {
			b, ok := f.Blocks[t.BlockNumber]
			if !ok {
				return fmt.Errorf("no timestamp for block %d", t.BlockNumber)
			}
			ts = b.Timestamp
		}
		_, err := tx.ExecContext(ctx,
			`INSERT OR IGNORE INTO transfers
			 (chain_id, block_number, block_hash, tx_hash, log_index, token, from_addr, to_addr, value, timestamp)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			chainID, t.BlockNumber, t.BlockHash, t.TxHash, t.LogIndex, strings.ToLower(token),
			t.From, t.To, t.Value.String(), ts)
		if err != nil {
			return err
		}
	}
	for _, b := range f.Blocks {
		if _, err := tx.ExecContext(ctx,
			"INSERT OR REPLACE INTO blocks (chain_id, block_number, block_hash, parent_hash) VALUES (?, ?, ?, ?)",
			chainID, b.Number, b.Hash, b.ParentHash); err != nil {
			return err
		}
	}
	if _, err := tx.ExecContext(ctx,
		`INSERT INTO cursor (chain_id, last_block) VALUES (?, ?)
		 ON CONFLICT(chain_id) DO UPDATE SET last_block = excluded.last_block`,
		chainID, f.Chunk.To); err != nil {
		return err
	}
	if f.Chunk.To >= reorgDepth {
		if _, err := tx.ExecContext(ctx, "DELETE FROM blocks WHERE chain_id = ? AND block_number <= ?",
			chainID, f.Chunk.To-reorgDepth); err != nil {
			return err
		}
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	if s.afterWrite != nil {
		s.afterWrite(f.Chunk)
	}
	return nil
}
