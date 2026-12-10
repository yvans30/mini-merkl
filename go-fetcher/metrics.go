package main

import (
	"encoding/json"
	"net/url"
	"os"
)

// runReport is the machine-readable record of one fetcher run. scripts/report.mjs merges it with the
// volumetrics read from the database to build a human-readable report and a comparison table between scans.
type runReport struct {
	StartedAt       string  `json:"startedAt"`
	DurationSeconds float64 `json:"durationSeconds"`
	Completed       bool    `json:"completed"`
	Error           string  `json:"error,omitempty"`

	ChainID               uint64  `json:"chainId"`
	Token                 string  `json:"token"`
	StartBlock            uint64  `json:"startBlock"`
	RangeSize             uint64  `json:"rangeSize"`
	Workers               int     `json:"workers"`
	BlockBatch            int     `json:"blockBatch"`
	Retries               int     `json:"retries"`
	AttemptTimeoutSeconds float64 `json:"attemptTimeoutSeconds"`
	LogsEndpoint          string  `json:"logsEndpoint"`
	BlocksEndpoint        string  `json:"blocksEndpoint,omitempty"`

	ChunksPlanned int    `json:"chunksPlanned"`
	Chunks        int    `json:"chunks"`
	Transfers     int    `json:"transfers"`
	FromBlock     uint64 `json:"fromBlock"`
	SafeHead      uint64 `json:"safeHead"`
	LastBlock     uint64 `json:"lastBlock"`
	TipFetches    int    `json:"tipFetches"`

	LogsRPC   Stats  `json:"logsRpc"`
	BlocksRPC *Stats `json:"blocksRpc,omitempty"` // absent when one endpoint serves both
}

// hostOf keeps only the host of an RPC URL: paths and query strings often hold API keys.
func hostOf(raw string) string {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return ""
	}
	return u.Host
}

func writeReport(path string, r runReport) error {
	data, err := json.MarshalIndent(r, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(path, append(data, '\n'), 0o644)
}
