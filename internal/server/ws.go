package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"sync"
	"time"

	"avalon/internal/rules"
	"avalon/internal/store"
	"github.com/coder/websocket"
	"github.com/gin-gonic/gin"
)

type wsClient struct {
	userID string
	conn   *websocket.Conn
	send   chan []byte
	done   chan struct{}
	once   sync.Once
}

func (c *wsClient) close() {
	c.once.Do(func() { close(c.done) })
}

func (s *Server) isUserOnline(userID string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.conns[userID]) > 0
}

func (s *Server) userIDsInRoom(ctx context.Context, roomID string) ([]string, error) {
	rows, err := s.pool.Query(ctx, `SELECT user_id FROM room_players WHERE room_id=$1 ORDER BY seat`, roomID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	ids := []string{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err == nil {
			ids = append(ids, id)
		}
	}
	return ids, rows.Err()
}

func (s *Server) sendRawToUser(userID string, payload []byte) {
	s.mu.Lock()
	conns := make([]*wsClient, 0, len(s.conns[userID]))
	for c := range s.conns[userID] {
		conns = append(conns, c)
	}
	s.mu.Unlock()

	for _, c := range conns {
		select {
		case c.send <- payload:
		case <-c.done:
		default:
			// 缓冲满时丢弃旧状态让位新状态（每次都是全量快照）
			select {
			case <-c.send:
			default:
			}
			select {
			case c.send <- payload:
			default:
			}
		}
	}
}

func (s *Server) sendStateToUser(ctx context.Context, userID string) {
	broadcastMu.Lock()
	defer broadcastMu.Unlock()
	snap, err := s.buildSnapshot(ctx, userID, s.isUserOnline)
	if err != nil {
		return
	}
	msg, _ := json.Marshal(map[string]any{"type": "state", "data": snap})
	s.sendRawToUser(userID, msg)
}

func (s *Server) broadcastUserIfInRoom(ctx context.Context, userID string) {
	var roomID string
	err := s.pool.QueryRow(ctx, `SELECT r.id FROM rooms r JOIN room_players rp ON rp.room_id=r.id WHERE rp.user_id=$1 AND r.status <> 'closed'`, userID).Scan(&roomID)
	if err == nil {
		s.broadcastRoom(ctx, roomID)
	}
}

// broadcastMu 串行化“读最新快照 -> 入队推送”，保证客户端不会先收到新状态再被旧状态覆盖。
var broadcastMu sync.Mutex

func (s *Server) broadcastRoom(ctx context.Context, roomID string) {
	defer s.ensureHostTimer(ctx, roomID)
	broadcastMu.Lock()
	defer broadcastMu.Unlock()

	ids, err := s.userIDsInRoom(ctx, roomID)
	if err != nil {
		return
	}
	for _, uid := range ids {
		snap, err := s.buildSnapshot(ctx, uid, s.isUserOnline)
		if err != nil {
			continue
		}
		msg, _ := json.Marshal(map[string]any{"type": "state", "data": snap})
		s.sendRawToUser(uid, msg)
	}
}

func (s *Server) broadcastRoomIDs(ctx context.Context, roomIDs []string) {
	for _, rid := range roomIDs {
		s.broadcastRoom(ctx, rid)
	}
}

func (s *Server) handleWS(c *gin.Context) {
	if !originAllowed(c.Request) {
		jsonError(c, http.StatusForbidden, "非法来源域名")
		return
	}
	u, err := s.userFromRequest(c)
	if err != nil {
		jsonError(c, http.StatusUnauthorized, "请先登录")
		return
	}
	ws, err := websocket.Accept(c.Writer, c.Request, &websocket.AcceptOptions{InsecureSkipVerify: true})
	if err != nil {
		return
	}
	ws.SetReadLimit(32 << 10)

	cl := &wsClient{
		userID: u.ID,
		conn:   ws,
		send:   make(chan []byte, 128),
		done:   make(chan struct{}),
	}
	ctx := context.Background()

	s.mu.Lock()
	if s.conns[u.ID] == nil {
		s.conns[u.ID] = map[*wsClient]bool{}
	}
	s.conns[u.ID][cl] = true
	s.mu.Unlock()

	_, _ = s.pool.Exec(ctx, `UPDATE users SET last_seen_at=now() WHERE id=$1`, u.ID)

	go s.writePump(cl)
	go s.pingLoop(cl)
	go func() {
		defer s.cleanupConn(cl)
		s.readPump(cl)
	}()

	s.sendStateToUser(ctx, u.ID)
	s.broadcastUserIfInRoom(ctx, u.ID)
}

func (s *Server) writePump(cl *wsClient) {
	for {
		select {
		case <-cl.done:
			_ = cl.conn.Close(websocket.StatusNormalClosure, "bye")
			return
		case b := <-cl.send:
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			err := cl.conn.Write(ctx, websocket.MessageText, b)
			cancel()
			if err != nil {
				cl.close()
				return
			}
		}
	}
}

// pingLoop 主动探测连接：手机断网、关机时 TCP 不会立即报错，必须靠心跳发现离线。
func (s *Server) pingLoop(cl *wsClient) {
	t := time.NewTicker(s.cfg.PingInterval)
	defer t.Stop()
	for {
		select {
		case <-cl.done:
			return
		case <-t.C:
			ctx, cancel := context.WithTimeout(context.Background(), s.cfg.PingTimeout)
			err := cl.conn.Ping(ctx)
			cancel()
			if err != nil {
				_ = cl.conn.CloseNow() // readPump 随即退出并清理在线状态
				return
			}
		}
	}
}

func (s *Server) cleanupConn(cl *wsClient) {
	cl.close()
	s.mu.Lock()
	if m, ok := s.conns[cl.userID]; ok {
		delete(m, cl)
		if len(m) == 0 {
			delete(s.conns, cl.userID)
		}
	}
	s.mu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	s.broadcastUserIfInRoom(ctx, cl.userID)
}

func (s *Server) readPump(cl *wsClient) {
	for {
		typ, data, err := cl.conn.Read(context.Background())
		if err != nil {
			return
		}
		if typ != websocket.MessageText {
			continue
		}
		var m wsMsg
		if err := json.Unmarshal(data, &m); err != nil {
			s.sendErrorToClient(cl, "消息格式不正确")
			continue
		}
		s.dispatchClientMessage(cl, m)
	}
}

func (s *Server) sendErrorToClient(cl *wsClient, msg string) {
	b, _ := json.Marshal(map[string]any{"type": "error", "message": msg})
	select {
	case cl.send <- b:
	case <-cl.done:
	default:
	}
}

func (s *Server) dispatchClientMessage(cl *wsClient, m wsMsg) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	switch m.Type {
	case "ping":
		// 服务端只回 state / error 两种消息：心跳用一次全量 state 同步回复
		s.sendStateToUser(ctx, cl.userID)
		return
	case "confirm_role", "propose_team", "vote_team", "play_quest_card", "inspect_player", "assassinate":
		roomID, err := s.applyGameAction(ctx, cl.userID, rules.Action{
			Type:      m.Type,
			TargetID:  m.TargetID,
			MemberIDs: m.MemberIDs,
			Approve:   m.Approve,
			Success:   m.Success,
		})
		if err != nil {
			s.sendErrorToClient(cl, err.Error())
			return
		}
		if roomID != "" {
			s.broadcastRoom(ctx, roomID)
		}
		return
	}

	roomIDs, err := s.handleRoomWSAction(ctx, cl.userID, m)
	if err != nil {
		s.sendErrorToClient(cl, err.Error())
		return
	}
	s.broadcastRoomIDs(ctx, roomIDs)
}

// applyGameAction 事务内锁定 games 行，校验并应用规则、同步各关系表，提交后再广播。
func (s *Server) applyGameAction(ctx context.Context, userID string, act rules.Action) (string, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return "", err
	}
	defer tx.Rollback(ctx)

	// 找到该用户当前所在的进行中房间（行锁保证同时进两个房间不会重复操作）
	var roomID string
	err = tx.QueryRow(ctx, `SELECT r.id FROM rooms r
		JOIN room_players rp ON rp.room_id=r.id
		WHERE rp.user_id=$1 AND r.status='playing' AND r.current_game_id IS NOT NULL`, userID).Scan(&roomID)
	if err != nil {
		return "", errors.New("你不在进行中的游戏房间中")
	}

	// 按规格：先锁这局游戏的行，处理并发投票与重复提交
	var stateJSON []byte
	err = tx.QueryRow(ctx, `SELECT g.state FROM games g JOIN rooms r ON r.current_game_id=g.id WHERE r.id=$1 AND r.status='playing' FOR UPDATE OF g`, roomID).Scan(&stateJSON)
	if err != nil {
		return "", errors.New("找不到当前对局")
	}
	var g rules.Game
	if err := json.Unmarshal(stateJSON, &g); err != nil {
		return "", errors.New("对局数据损坏")
	}

	next, err := g.Apply(userID, act)
	if err != nil {
		return "", err
	}
	if err := store.SaveGameTx(ctx, tx, roomID, next, false); err != nil {
		return "", err
	}
	_, _ = tx.Exec(ctx, `UPDATE users SET last_seen_at=now() WHERE id=$1`, userID)
	if err := tx.Commit(ctx); err != nil {
		return "", err
	}
	return roomID, nil
}
