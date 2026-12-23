package store

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"avalon/internal/rules"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

const SchemaSQL = `
CREATE TABLE IF NOT EXISTS users (
    id text PRIMARY KEY,
    secret_hash text NOT NULL UNIQUE,
    nickname text NOT NULL,
    avatar text NOT NULL,
    last_seen_at timestamptz NOT NULL DEFAULT now(),
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS rooms (
    id text PRIMARY KEY,
    code varchar(4) NOT NULL,
    password_hash text,
    host_user_id text NOT NULL REFERENCES users(id),
    status text NOT NULL DEFAULT 'lobby',
    settings jsonb NOT NULL DEFAULT '{"mordred":false,"oberon":false,"lady":false}',
    current_game_id text,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS rooms_active_code_idx ON rooms(code) WHERE status <> 'closed';

CREATE TABLE IF NOT EXISTS room_players (
    room_id text NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    seat int NOT NULL,
    joined_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (room_id, user_id),
    CONSTRAINT room_players_room_seat_key UNIQUE (room_id, seat) DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE IF NOT EXISTS games (
    id text PRIMARY KEY,
    room_id text NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    phase text NOT NULL,
    round int NOT NULL,
    leader_seat int NOT NULL,
    reject_count int NOT NULL,
    lady_holder_id text,
    settings jsonb NOT NULL,
    assassin_target_id text,
    winner text,
    win_reason text,
    state jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    ended_at timestamptz
);
CREATE INDEX IF NOT EXISTS games_room_idx ON games(room_id);

CREATE TABLE IF NOT EXISTS game_players (
    game_id text NOT NULL REFERENCES games(id) ON DELETE CASCADE,
    user_id text NOT NULL REFERENCES users(id),
    seat int NOT NULL,
    role text NOT NULL,
    PRIMARY KEY (game_id, user_id)
);

CREATE TABLE IF NOT EXISTS proposals (
    id text PRIMARY KEY,
    game_id text NOT NULL REFERENCES games(id) ON DELETE CASCADE,
    round int NOT NULL,
    attempt int NOT NULL,
    leader_id text NOT NULL,
    member_ids jsonb NOT NULL,
    result text
);

CREATE TABLE IF NOT EXISTS team_votes (
    proposal_id text NOT NULL REFERENCES proposals(id) ON DELETE CASCADE,
    user_id text NOT NULL,
    approve boolean NOT NULL,
    PRIMARY KEY (proposal_id, user_id)
);

CREATE TABLE IF NOT EXISTS quests (
    game_id text NOT NULL REFERENCES games(id) ON DELETE CASCADE,
    round int NOT NULL,
    fail_count int NOT NULL,
    result text NOT NULL,
    PRIMARY KEY (game_id, round)
);

CREATE TABLE IF NOT EXISTS quest_cards (
    game_id text NOT NULL REFERENCES games(id) ON DELETE CASCADE,
    round int NOT NULL,
    user_id text NOT NULL,
    success boolean NOT NULL,
    PRIMARY KEY (game_id, round, user_id)
);

CREATE TABLE IF NOT EXISTS lady_checks (
    game_id text NOT NULL REFERENCES games(id) ON DELETE CASCADE,
    round int NOT NULL,
    holder_id text NOT NULL,
    target_id text NOT NULL,
    PRIMARY KEY (game_id, round, holder_id)
);
`

func Connect(ctx context.Context, databaseURL string) (*pgxpool.Pool, error) {
	cfg, err := pgxpool.ParseConfig(databaseURL)
	if err != nil {
		return nil, err
	}
	cfg.MaxConns = 20
	cfg.ConnConfig.ConnectTimeout = 5 * time.Second
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, err
	}
	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		return nil, err
	}
	return pool, nil
}

func Migrate(ctx context.Context, pool *pgxpool.Pool) error {
	_, err := pool.Exec(ctx, SchemaSQL)
	return err
}

// SaveGameTx 将内存中已通过 rules.Apply 校验的状态在同一事务内落库（games 行已被 FOR UPDATE 锁定）。
func SaveGameTx(ctx context.Context, tx pgx.Tx, roomID string, g *rules.Game, isNew bool) error {
	b, err := json.Marshal(g)
	if err != nil {
		return err
	}
	var ladyHolder any
	if g.LadyHolderID != "" {
		ladyHolder = g.LadyHolderID
	}
	var winner, winReason, targetID any
	if g.Winner != "" {
		winner = g.Winner
	}
	if g.WinReason != "" {
		winReason = g.WinReason
	}
	if g.AssassinTargetID != "" {
		targetID = g.AssassinTargetID
	}
	settingsJSON, _ := json.Marshal(g.Settings)

	if isNew {
		_, err = tx.Exec(ctx, `INSERT INTO games
			(id, room_id, phase, round, leader_seat, reject_count, lady_holder_id, settings, assassin_target_id, winner, win_reason, state)
			VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
			g.ID, roomID, g.Phase, g.Round, g.LeaderSeat, g.RejectCount, ladyHolder, settingsJSON, targetID, winner, winReason, b)
	} else {
		_, err = tx.Exec(ctx, `UPDATE games SET
			phase=$2, round=$3, leader_seat=$4, reject_count=$5, lady_holder_id=$6, assassin_target_id=$7,
			winner=$8, win_reason=$9, state=$10,
			ended_at = CASE WHEN $2 = 'game_over' THEN COALESCE(ended_at, now()) ELSE NULL END
			WHERE id=$1`,
			g.ID, g.Phase, g.Round, g.LeaderSeat, g.RejectCount, ladyHolder, targetID, winner, winReason, b)
	}
	if err != nil {
		return fmt.Errorf("save game: %w", err)
	}

	for _, p := range g.Players {
		if _, err := tx.Exec(ctx, `INSERT INTO game_players (game_id, user_id, seat, role)
			VALUES ($1,$2,$3,$4) ON CONFLICT (game_id, user_id) DO NOTHING`, g.ID, p.ID, p.Seat, string(p.Role)); err != nil {
			return err
		}
	}

	for _, pr := range g.Proposals {
		members, _ := json.Marshal(pr.MemberIDs)
		var result any
		if pr.Result != "" {
			result = pr.Result
		}
		if _, err := tx.Exec(ctx, `INSERT INTO proposals (id, game_id, round, attempt, leader_id, member_ids, result)
			VALUES ($1,$2,$3,$4,$5,$6,$7)
			ON CONFLICT (id) DO UPDATE SET result = EXCLUDED.result`,
			pr.ID, g.ID, pr.Round, pr.Attempt, pr.LeaderID, members, result); err != nil {
			return err
		}
		for uid, approve := range pr.Votes {
			if _, err := tx.Exec(ctx, `INSERT INTO team_votes (proposal_id, user_id, approve)
				VALUES ($1,$2,$3) ON CONFLICT (proposal_id, user_id) DO NOTHING`, pr.ID, uid, approve); err != nil {
				return err
			}
		}
	}

	for _, q := range g.Quests {
		res := "success"
		if !q.Success {
			res = "fail"
		}
		if _, err := tx.Exec(ctx, `INSERT INTO quests (game_id, round, fail_count, result)
			VALUES ($1,$2,$3,$4)
			ON CONFLICT (game_id, round) DO UPDATE SET fail_count=EXCLUDED.fail_count, result=EXCLUDED.result`,
			g.ID, q.Round, q.FailCount, res); err != nil {
			return err
		}
	}

	// quest_cards 只在出牌后追加，联合主键确保每人每轮至多一张且明细永不发给前端
	for round, cards := range g.QuestCards {
		for uid, ok := range cards {
			if _, err := tx.Exec(ctx, `INSERT INTO quest_cards (game_id, round, user_id, success)
				VALUES ($1,$2,$3,$4) ON CONFLICT (game_id, round, user_id) DO NOTHING`, g.ID, round, uid, ok); err != nil {
				return err
			}
		}
	}

	for _, lc := range g.LadyChecks {
		if _, err := tx.Exec(ctx, `INSERT INTO lady_checks (game_id, round, holder_id, target_id)
			VALUES ($1,$2,$3,$4) ON CONFLICT (game_id, round, holder_id) DO NOTHING`,
			g.ID, lc.Round, lc.HolderID, lc.TargetID); err != nil {
			return err
		}
	}
	return nil
}
