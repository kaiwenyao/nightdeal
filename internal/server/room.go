package server

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"encoding/json"
	"errors"
	"math/big"
	mathrand "math/rand"
	"net/http"
	"strings"
	"time"

	"avalon/internal/rules"
	"avalon/internal/store"
	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"golang.org/x/crypto/bcrypt"
)

type roomRow struct {
	ID            string
	Code          string
	PasswordHash  *string
	HostUserID    string
	Status        string
	Settings      rules.Settings
	CurrentGameID *string
	HasPassword   bool
}

func scanRoom(row pgx.Row) (*roomRow, error) {
	var r roomRow
	var settingsJSON []byte
	err := row.Scan(&r.ID, &r.Code, &r.PasswordHash, &r.HostUserID, &r.Status, &settingsJSON, &r.CurrentGameID, &r.HasPassword)
	if err != nil {
		return nil, err
	}
	_ = json.Unmarshal(settingsJSON, &r.Settings)
	return &r, nil
}

const roomSelectCols = `id, code, password_hash, host_user_id, status, settings, current_game_id, (password_hash IS NOT NULL) AS has_password`

func (s *Server) loadRoomByCodeTx(ctx context.Context, tx pgx.Tx, code string, forUpdate bool) (*roomRow, error) {
	q := `SELECT ` + roomSelectCols + ` FROM rooms WHERE code=$1 AND status <> 'closed'`
	if forUpdate {
		q += ` FOR UPDATE`
	}
	r, err := scanRoom(tx.QueryRow(ctx, q, code))
	if err != nil {
		return nil, err
	}
	return r, nil
}

func (s *Server) loadRoomByIDTx(ctx context.Context, tx pgx.Tx, id string, forUpdate bool) (*roomRow, error) {
	q := `SELECT ` + roomSelectCols + ` FROM rooms WHERE id=$1`
	if forUpdate {
		q += ` FOR UPDATE`
	}
	return scanRoom(tx.QueryRow(ctx, q, id))
}

// leaveLobbyRoomTx 调用方必须已锁定目标房间行（FOR UPDATE）。返回该房间剩余成员。
func leaveLobbyRoomTx(ctx context.Context, tx pgx.Tx, roomID, userID string) ([]string, error) {
	if _, err := tx.Exec(ctx, `DELETE FROM room_players WHERE room_id=$1 AND user_id=$2`, roomID, userID); err != nil {
		return nil, err
	}
	rows, err := tx.Query(ctx, `SELECT user_id FROM room_players WHERE room_id=$1 ORDER BY seat`, roomID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	remaining := []string{}
	for rows.Next() {
		var uid string
		if err := rows.Scan(&uid); err != nil {
			return nil, err
		}
		remaining = append(remaining, uid)
	}
	rows.Close()

	if len(remaining) == 0 {
		_, err = tx.Exec(ctx, `UPDATE rooms SET status='closed', current_game_id=NULL WHERE id=$1`, roomID)
		return remaining, err
	}
	for i, uid := range remaining {
		if _, err := tx.Exec(ctx, `UPDATE room_players SET seat=$3 WHERE room_id=$1 AND user_id=$2`, roomID, uid, i+1); err != nil {
			return nil, err
		}
	}
	// 若离开的是房主，转给座位最靠前的剩余成员
	_, err = tx.Exec(ctx, `UPDATE rooms SET host_user_id=$2 WHERE id=$1 AND NOT EXISTS (SELECT 1 FROM room_players WHERE room_id=$1 AND user_id=rooms.host_user_id)`,
		roomID, remaining[0])
	return remaining, err
}

// lockUserTx 串行化同一玩家的建房/进房，保证同时只在一个活跃房间。
// NO KEY UPDATE 不会阻塞其他事务对 users 的外键检查。
func lockUserTx(ctx context.Context, tx pgx.Tx, userID string) error {
	var one int
	return tx.QueryRow(ctx, `SELECT 1 FROM users WHERE id=$1 FOR NO KEY UPDATE`, userID).Scan(&one)
}

// createRoomForUser 返回新房间号，以及因此离开的旧房间 ID（没有则为空）。
func (s *Server) createRoomForUser(ctx context.Context, userID string, password string) (code, leftRoomID string, err error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return "", "", err
	}
	defer tx.Rollback(ctx)
	if err := lockUserTx(ctx, tx, userID); err != nil {
		return "", "", err
	}

	// 若用户在别的活跃房间：大厅房自动退出；进行中的局拒绝另建
	curRoom, err := s.getUserRoomTx(ctx, tx, userID)
	if err == nil {
		r, err := s.loadRoomByIDTx(ctx, tx, curRoom, true)
		if err != nil {
			return "", "", err
		}
		if r.Status == "playing" {
			over, oerr := s.currentGameOverTx(ctx, tx, r)
			if oerr != nil {
				return "", "", oerr
			}
			if !over {
				return "", "", errors.New("你正在一局进行中的游戏里，请先结束或作废当前对局")
			}
		}
		if _, err := leaveLobbyRoomTx(ctx, tx, r.ID, userID); err != nil {
			return "", "", err
		}
		leftRoomID = r.ID
	}

	var pwHash any
	if password != "" {
		if len(password) > 32 {
			return "", "", errors.New("房间密码不能超过 32 个字符")
		}
		h, err := bcrypt.GenerateFromPassword([]byte(password), bcrypt.DefaultCost)
		if err != nil {
			return "", "", err
		}
		pwHash = string(h)
	}

	code = ""
	for i := 0; i < 50; i++ {
		nBig, _ := rand.Int(rand.Reader, big.NewInt(9000))
		candidate := itoa4(1000 + int(nBig.Int64()))
		var exists bool
		_ = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM rooms WHERE code=$1 AND status <> 'closed')`, candidate).Scan(&exists)
		if !exists {
			code = candidate
			break
		}
	}
	if code == "" {
		return "", "", errors.New("暂时无法分配房间号，请重试")
	}
	roomID := newID()
	settingsJSON := `{"mordred":false,"oberon":false,"lady":false}`
	if _, err := tx.Exec(ctx, `INSERT INTO rooms (id, code, password_hash, host_user_id, status, settings) VALUES ($1,$2,$3,$4,'lobby',$5)`,
		roomID, code, pwHash, userID, settingsJSON); err != nil {
		return "", "", err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO room_players (room_id, user_id, seat) VALUES ($1,$2,1)`, roomID, userID); err != nil {
		return "", "", err
	}
	if err := tx.Commit(ctx); err != nil {
		return "", "", err
	}
	return code, leftRoomID, nil
}

func itoa4(n int) string {
	b := []byte{byte('0' + (n/1000)%10), byte('0' + (n/100)%10), byte('0' + (n/10)%10), byte('0' + n%10)}
	return string(b)
}

// joinRoomForUser 返回房间号，以及因此离开的旧房间 ID（没有则为空）。
func (s *Server) joinRoomForUser(ctx context.Context, userID, ip, code, password string) (joined, leftRoomID string, err error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return "", "", err
	}
	defer tx.Rollback(ctx)
	if err := lockUserTx(ctx, tx, userID); err != nil {
		return "", "", err
	}
	// 目标房与当前所在房按固定顺序加锁，避免两人互换房间时死锁
	if _, err := tx.Exec(ctx, `SELECT id FROM rooms WHERE status <> 'closed' AND (code=$1
		OR id IN (SELECT room_id FROM room_players WHERE user_id=$2)) ORDER BY id FOR UPDATE`, code, userID); err != nil {
		return "", "", err
	}

	r, err := s.loadRoomByCodeTx(ctx, tx, code, true)
	if err != nil {
		return "", "", &statusError{http.StatusNotFound, "房间不存在或已关闭"}
	}

	// 原玩家回座不受密码/满员/已开局限制
	var already bool
	_ = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM room_players WHERE room_id=$1 AND user_id=$2)`, r.ID, userID).Scan(&already)
	if already {
		return r.Code, "", tx.Commit(ctx)
	}

	if r.Status != "lobby" {
		return "", "", &statusError{http.StatusForbidden, "游戏已经开始，新玩家不能进入（原玩家可直接回座）"}
	}
	var count int
	if err := tx.QueryRow(ctx, `SELECT COUNT(*) FROM room_players WHERE room_id=$1`, r.ID).Scan(&count); err != nil {
		return "", "", err
	}
	if count >= 10 {
		return "", "", &statusError{http.StatusForbidden, "房间已满（最多 10 人）"}
	}
	if r.PasswordHash != nil && *r.PasswordHash != "" {
		if allowed, retryAfter := s.takePwAttempt(userID, ip); !allowed {
			return "", "", &statusError{http.StatusTooManyRequests, "密码错误次数过多，请 " + itoaSec(retryAfter) + " 秒后再试"}
		}
		if bcrypt.CompareHashAndPassword([]byte(*r.PasswordHash), []byte(password)) != nil {
			return "", "", &statusError{http.StatusForbidden, "房间密码错误"}
		}
		s.refundPwAttempt(userID, ip)
	}

	curRoom, err := s.getUserRoomTx(ctx, tx, userID)
	if err == nil && curRoom != r.ID {
		old, err := s.loadRoomByIDTx(ctx, tx, curRoom, true)
		if err != nil {
			return "", "", err
		}
		if old.Status == "playing" {
			over, oerr := s.currentGameOverTx(ctx, tx, old)
			if oerr != nil {
				return "", "", oerr
			}
			if !over {
				return "", "", &statusError{http.StatusConflict, "你正在另一局进行中的游戏里，无法加入其他房间"}
			}
		}
		if _, err := leaveLobbyRoomTx(ctx, tx, old.ID, userID); err != nil {
			return "", "", err
		}
		leftRoomID = old.ID
	}

	// 找最小空座位
	used := map[int]bool{}
	rows, err := tx.Query(ctx, `SELECT seat FROM room_players WHERE room_id=$1`, r.ID)
	if err != nil {
		return "", "", err
	}
	for rows.Next() {
		var st int
		_ = rows.Scan(&st)
		used[st] = true
	}
	rows.Close()
	seat := 1
	for used[seat] {
		seat++
	}
	if _, err := tx.Exec(ctx, `INSERT INTO room_players (room_id, user_id, seat) VALUES ($1,$2,$3)`, r.ID, userID, seat); err != nil {
		return "", "", err
	}
	if err := tx.Commit(ctx); err != nil {
		return "", "", err
	}
	return r.Code, leftRoomID, nil
}

// currentGameOverTx 判断房间当前对局是否已结束（调用方需已持有房间行锁）。
func (s *Server) currentGameOverTx(ctx context.Context, tx pgx.Tx, r *roomRow) (bool, error) {
	if r.Status != "playing" || r.CurrentGameID == nil {
		return false, nil
	}
	var phase string
	if err := tx.QueryRow(ctx, `SELECT phase FROM games WHERE id=$1`, *r.CurrentGameID).Scan(&phase); err != nil {
		return false, err
	}
	return phase == rules.PhaseGameOver, nil
}

type statusError struct {
	code int
	msg  string
}

func (e *statusError) Error() string { return e.msg }

func (s *Server) handleCreateRoom(c *gin.Context) {
	u, err := s.userFromRequest(c)
	if err != nil {
		jsonError(c, http.StatusUnauthorized, "请先设置昵称进入")
		return
	}
	var req struct {
		Password string `json:"password"`
	}
	_ = c.ShouldBindJSON(&req)
	code, leftRoomID, err := s.createRoomForUser(c.Request.Context(), u.ID, req.Password)
	if err != nil {
		if se, ok := err.(*statusError); ok {
			jsonError(c, se.code, se.msg)
			return
		}
		jsonError(c, http.StatusConflict, err.Error())
		return
	}
	if leftRoomID != "" {
		s.broadcastRoom(c.Request.Context(), leftRoomID) // 通知旧房间里剩下的人
	}
	s.broadcastUserIfInRoom(c.Request.Context(), u.ID)
	c.JSON(200, gin.H{"code": code})
}

func (s *Server) handleJoinRoom(c *gin.Context) {
	u, err := s.userFromRequest(c)
	if err != nil {
		jsonError(c, http.StatusUnauthorized, "请先设置昵称进入")
		return
	}
	var req struct {
		Password string `json:"password"`
	}
	_ = c.ShouldBindJSON(&req)
	code, leftRoomID, err := s.joinRoomForUser(c.Request.Context(), u.ID, c.ClientIP(), c.Param("code"), req.Password)
	if err != nil {
		if se, ok := err.(*statusError); ok {
			jsonError(c, se.code, se.msg)
			return
		}
		jsonError(c, http.StatusConflict, err.Error())
		return
	}
	// 如果该玩家已连着 WS（例如重进房间），立即推送新房间状态
	if leftRoomID != "" {
		s.broadcastRoom(c.Request.Context(), leftRoomID) // 通知旧房间里剩下的人
	}
	s.broadcastUserIfInRoom(c.Request.Context(), u.ID)
	c.JSON(200, gin.H{"code": code})
}

// 密码错误限流：同一玩家 1 分钟内最多错 5 次；同一 IP 最多错 20 次，防止换新会话绕过。
const (
	pwWindow      = time.Minute
	pwMaxPerUser  = 5
	pwMaxPerIP    = 20
	pwUserKeyPref = "user:"
	pwIPKeyPref   = "ip:"
)

// takePwAttempt 在校验密码之前原子地检查并占用一次尝试机会，并发请求也不能突破上限。
func (s *Server) takePwAttempt(userID, ip string) (bool, int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	for k, times := range s.pwFails {
		for len(times) > 0 && now.Sub(times[0]) >= pwWindow {
			times = times[1:]
		}
		if len(times) == 0 {
			delete(s.pwFails, k)
		} else {
			s.pwFails[k] = times
		}
	}
	userKey, ipKey := pwUserKeyPref+userID, pwIPKeyPref+ip
	for _, l := range []struct {
		key string
		max int
	}{{userKey, pwMaxPerUser}, {ipKey, pwMaxPerIP}} {
		if times := s.pwFails[l.key]; len(times) >= l.max {
			return false, int((pwWindow - now.Sub(times[0])).Seconds()) + 1
		}
	}
	s.pwFails[userKey] = append(s.pwFails[userKey], now)
	s.pwFails[ipKey] = append(s.pwFails[ipKey], now)
	return true, 0
}

// refundPwAttempt 密码正确时退还占用的次数。
func (s *Server) refundPwAttempt(userID, ip string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.pwFails, pwUserKeyPref+userID)
	ipKey := pwIPKeyPref + ip
	if n := len(s.pwFails[ipKey]); n > 0 {
		s.pwFails[ipKey] = s.pwFails[ipKey][:n-1]
	}
}

func itoaSec(n int) string {
	if n < 10 {
		return string(rune('0' + n))
	}
	if n > 99 {
		n = 99
	}
	return string([]byte{byte('0' + n/10), byte('0' + n%10)})
}

// LobbyActions

type wsMsg struct {
	Type      string   `json:"type"`
	MemberIDs []string `json:"member_ids"`
	TargetID  string   `json:"target_id"`
	Approve   bool     `json:"approve"`
	Success   bool     `json:"success"`
	Mordred   *bool    `json:"mordred"`
	Oberon    *bool    `json:"oberon"`
	Lady      *bool    `json:"lady"`
	Password  *string  `json:"password"`
	UserIDs   []string `json:"user_ids"`
}

func (s *Server) handleRoomWSAction(ctx context.Context, userID string, m wsMsg) (roomIDsToNotify []string, err error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)

	roomID, err := s.getUserRoomTx(ctx, tx, userID)
	if err != nil {
		return nil, errors.New("你不在任何房间中")
	}
	r, err := s.loadRoomByIDTx(ctx, tx, roomID, true)
	if err != nil {
		return nil, err
	}

	switch m.Type {
	case "update_settings":
		if r.Status != "lobby" {
			return nil, errors.New("开局后设置已锁定")
		}
		if r.HostUserID != userID {
			return nil, errors.New("只有房主可以修改房间设置")
		}
		st := r.Settings
		if m.Mordred != nil {
			st.Mordred = *m.Mordred
		}
		if m.Oberon != nil {
			st.Oberon = *m.Oberon
		}
		if m.Lady != nil {
			st.Lady = *m.Lady
		}
		sj, _ := json.Marshal(st)
		if m.Password != nil {
			var pwHash any
			if *m.Password != "" {
				if len(*m.Password) > 32 {
					return nil, errors.New("房间密码不能超过 32 个字符")
				}
				h, herr := bcrypt.GenerateFromPassword([]byte(*m.Password), bcrypt.DefaultCost)
				if herr != nil {
					return nil, herr
				}
				pwHash = string(h)
			}
			_, err = tx.Exec(ctx, `UPDATE rooms SET settings=$2, password_hash=$3 WHERE id=$1`, roomID, sj, pwHash)
		} else {
			_, err = tx.Exec(ctx, `UPDATE rooms SET settings=$2 WHERE id=$1`, roomID, sj)
		}
		if err != nil {
			return nil, err
		}
		if err := tx.Commit(ctx); err != nil {
			return nil, err
		}
		return []string{roomID}, nil

	case "reorder_seats":
		if r.Status != "lobby" {
			return nil, errors.New("开局后座位已锁定")
		}
		if r.HostUserID != userID {
			return nil, errors.New("只有房主可以调整座位")
		}
		rows, qerr := tx.Query(ctx, `SELECT user_id FROM room_players WHERE room_id=$1`, roomID)
		if qerr != nil {
			return nil, qerr
		}
		existing := map[string]bool{}
		for rows.Next() {
			var uid string
			_ = rows.Scan(&uid)
			existing[uid] = true
		}
		rows.Close()
		seen := map[string]bool{}
		if len(m.UserIDs) != len(existing) {
			return nil, errors.New("座位列表必须包含房间里的全部玩家")
		}
		for _, uid := range m.UserIDs {
			if !existing[uid] || seen[uid] {
				return nil, errors.New("座位列表与当前房间玩家不匹配")
			}
			seen[uid] = true
		}
		for i, uid := range m.UserIDs {
			if _, err := tx.Exec(ctx, `UPDATE room_players SET seat=$3 WHERE room_id=$1 AND user_id=$2`, roomID, uid, i+1); err != nil {
				return nil, err
			}
		}
		if err := tx.Commit(ctx); err != nil {
			return nil, err
		}
		return []string{roomID}, nil

	case "leave_room":
		if r.Status != "lobby" {
			over, oerr := s.currentGameOverTx(ctx, tx, r)
			if oerr != nil {
				return nil, oerr
			}
			if !over {
				return nil, errors.New("游戏进行中不能离开房间；房主可作废本局让大家回大厅")
			}
		}
		if _, err := leaveLobbyRoomTx(ctx, tx, roomID, userID); err != nil {
			return nil, err
		}
		if err := tx.Commit(ctx); err != nil {
			return nil, err
		}
		// 离开后给离开者也推送新状态（room=null）
		s.sendStateToUser(ctx, userID)
		return []string{roomID}, nil

	case "kick_player":
		if r.Status != "lobby" {
			return nil, errors.New("游戏进行中不能踢出玩家")
		}
		if r.HostUserID != userID {
			return nil, errors.New("只有房主可以踢出玩家")
		}
		if m.TargetID == userID {
			return nil, errors.New("不能踢出自己")
		}
		var inRoom bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM room_players WHERE room_id=$1 AND user_id=$2)`, roomID, m.TargetID).Scan(&inRoom); err != nil {
			return nil, err
		}
		if !inRoom {
			return nil, errors.New("目标玩家不在房间中")
		}
		if _, err := leaveLobbyRoomTx(ctx, tx, roomID, m.TargetID); err != nil {
			return nil, err
		}
		if err := tx.Commit(ctx); err != nil {
			return nil, err
		}
		// 被踢者收到 room=null，其余人收到紧凑座位后的房间状态
		s.sendStateToUser(ctx, m.TargetID)
		return []string{roomID}, nil

	case "start_game":
		if r.Status != "lobby" {
			return nil, errors.New("游戏已经开始了")
		}
		if r.HostUserID != userID {
			return nil, errors.New("只有房主可以开始游戏")
		}
		gp, err := s.loadLobbyPlayersTx(ctx, tx, roomID)
		if err != nil {
			return nil, err
		}
		offline := []string{}
		for _, p := range gp {
			if !s.isUserOnline(p.ID) {
				offline = append(offline, p.Nickname)
			}
		}
		if len(offline) > 0 {
			return nil, errors.New("以下玩家不在线，无法开始游戏：" + strings.Join(offline, "、"))
		}
		seedBytes := make([]byte, 8)
		_, _ = rand.Read(seedBytes)
		seed := int64(binary.LittleEndian.Uint64(seedBytes))
		g, gerr := rules.NewGame(newID(), r.Settings, gp, mathrand.New(mathrand.NewSource(seed)))
		if gerr != nil {
			return nil, gerr // 直接返回“人数与角色不匹配”的具体原因
		}
		if err := store.SaveGameTx(ctx, tx, roomID, g, true); err != nil {
			return nil, err
		}
		if _, err := tx.Exec(ctx, `UPDATE rooms SET status='playing', current_game_id=$2 WHERE id=$1`, roomID, g.ID); err != nil {
			return nil, err
		}
		if err := tx.Commit(ctx); err != nil {
			return nil, err
		}
		return []string{roomID}, nil

	case "abort_game", "back_to_lobby":
		if r.HostUserID != userID {
			return nil, errors.New("只有房主可以作废本局或带大家回大厅")
		}
		if r.Status != "playing" {
			return nil, errors.New("当前不在游戏对局中")
		}
		if _, err := tx.Exec(ctx, `UPDATE games SET ended_at=COALESCE(ended_at, now()) WHERE room_id=$1 AND ended_at IS NULL`, roomID); err != nil {
			return nil, err
		}
		if _, err := tx.Exec(ctx, `UPDATE rooms SET status='lobby', current_game_id=NULL WHERE id=$1`, roomID); err != nil {
			return nil, err
		}
		if err := tx.Commit(ctx); err != nil {
			return nil, err
		}
		return []string{roomID}, nil
	}
	return nil, errors.New("未知的操作类型")
}

func (s *Server) loadLobbyPlayersTx(ctx context.Context, tx pgx.Tx, roomID string) ([]rules.Player, error) {
	rows, err := tx.Query(ctx, `SELECT u.id, u.nickname, u.avatar, rp.seat FROM room_players rp
		JOIN users u ON u.id=rp.user_id WHERE rp.room_id=$1 ORDER BY rp.seat`, roomID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []rules.Player{}
	for rows.Next() {
		var p rules.Player
		if err := rows.Scan(&p.ID, &p.Nickname, &p.Avatar, &p.Seat); err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, nil
}

// Snapshot：按观看者生成房间 + 该玩家可见的一局状态

func (s *Server) buildSnapshot(ctx context.Context, viewerID string, onlineFn func(string) bool) (map[string]any, error) {
	var me AuthUser
	err := s.pool.QueryRow(ctx, `SELECT id, nickname, avatar FROM users WHERE id=$1`, viewerID).Scan(&me.ID, &me.Nickname, &me.Avatar)
	if err != nil {
		return map[string]any{"me": nil, "room": nil, "game": nil}, nil
	}
	isOnline := func(id string) bool {
		if id == viewerID {
			return true
		}
		return onlineFn(id)
	}

	var roomID string
	err = s.pool.QueryRow(ctx, `SELECT r.id FROM rooms r
		JOIN room_players rp ON rp.room_id=r.id WHERE rp.user_id=$1 AND r.status <> 'closed'`, viewerID).Scan(&roomID)
	if err != nil {
		return map[string]any{"me": me, "room": nil, "game": nil}, nil
	}

	r, err := scanRoom(s.pool.QueryRow(ctx, `SELECT `+roomSelectCols+` FROM rooms WHERE id=$1`, roomID))
	if err != nil {
		return map[string]any{"me": me, "room": nil, "game": nil}, nil
	}

	rows, err := s.pool.Query(ctx, `SELECT u.id, u.nickname, u.avatar, rp.seat FROM room_players rp
		JOIN users u ON u.id=rp.user_id WHERE rp.room_id=$1 ORDER BY rp.seat`, roomID)
	if err != nil {
		return nil, err
	}
	roomPlayers := []map[string]any{}
	nameMap := map[string]AuthUser{}
	playerIDs := []string{}
	for rows.Next() {
		var id, nick, av string
		var seat int
		if err := rows.Scan(&id, &nick, &av, &seat); err != nil {
			rows.Close()
			return nil, err
		}
		nameMap[id] = AuthUser{ID: id, Nickname: nick, Avatar: av}
		playerIDs = append(playerIDs, id)
		roomPlayers = append(roomPlayers, map[string]any{
			"id": id, "nickname": nick, "avatar": av, "seat": seat, "online": isOnline(id),
		})
	}
	rows.Close()

	cfgWarning := ""
	if r.Status == "lobby" {
		if err := rules.ValidateSettings(len(roomPlayers), r.Settings); err != nil {
			cfgWarning = err.Error()
		}
	}

	roomMap := map[string]any{
		"code":           r.Code,
		"status":         r.Status,
		"host_id":        r.HostUserID,
		"has_password":   r.HasPassword,
		"settings":       r.Settings,
		"players":        roomPlayers,
		"config_warning": cfgWarning,
	}
	out := map[string]any{"me": me, "room": roomMap, "game": nil}

	if r.Status == "playing" && r.CurrentGameID != nil {
		var stateJSON []byte
		err := s.pool.QueryRow(ctx, `SELECT state FROM games WHERE id=$1`, *r.CurrentGameID).Scan(&stateJSON)
		if err == nil {
			var g rules.Game
			if json.Unmarshal(stateJSON, &g) == nil {
				// 同步最新昵称头像，角色/座位/牌局状态仍来自数据库持久化快照
				for i := range g.Players {
					if u, ok := nameMap[g.Players[i].ID]; ok {
						g.Players[i].Nickname = u.Nickname
						g.Players[i].Avatar = u.Avatar
					}
				}
				out["game"] = rules.BuildGameView(&g, viewerID, isOnline)
			}
		}
	}
	_ = playerIDs
	return out, nil
}

// 房主离线 30 秒转移

type hostTimer struct {
	hostID  string
	timer   *time.Timer
	expired bool // 已到期但当时没有在线的接任者，等有人上线时立即转移
}

// ensureHostTimer 让计时状态与“房主是否在线”保持一致，每次房间广播后调用。
// 计时器只在内存中：服务重启后，由第一个连回来的玩家触发广播并重新开始计时。
func (s *Server) ensureHostTimer(ctx context.Context, roomID string) {
	var hostID, status string
	err := s.pool.QueryRow(ctx, `SELECT host_user_id, status FROM rooms WHERE id=$1`, roomID).Scan(&hostID, &status)
	if err != nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	cur := s.hostTimers[roomID]
	if status == "closed" || len(s.conns[hostID]) > 0 {
		if cur != nil {
			cur.timer.Stop()
			delete(s.hostTimers, roomID)
		}
		return
	}
	if cur != nil && cur.hostID == hostID {
		if cur.expired {
			go s.handleHostTimeout(roomID, cur)
		}
		return
	}
	if cur != nil {
		cur.timer.Stop()
	}
	ht := &hostTimer{hostID: hostID}
	ht.timer = time.AfterFunc(s.cfg.HostTimeout, func() { s.handleHostTimeout(roomID, ht) })
	s.hostTimers[roomID] = ht
}

func (s *Server) handleHostTimeout(roomID string, ht *hostTimer) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	s.mu.Lock()
	if s.hostTimers[roomID] != ht {
		s.mu.Unlock()
		return // 房主已回来或已换人
	}
	ht.expired = true
	s.mu.Unlock()

	ids, err := s.userIDsInRoom(ctx, roomID)
	if err != nil {
		return // 保留 expired，下次广播时重试
	}

	s.mu.Lock()
	newHost := ""
	if s.hostTimers[roomID] == ht && len(s.conns[ht.hostID]) == 0 {
		for i, uid := range ids {
			if uid != ht.hostID {
				continue
			}
			for offset := 1; offset < len(ids); offset++ {
				if cand := ids[(i+offset)%len(ids)]; len(s.conns[cand]) > 0 {
					newHost = cand
					break
				}
			}
			break
		}
	}
	s.mu.Unlock()
	if newHost == "" {
		return
	}

	tag, err := s.pool.Exec(ctx, `UPDATE rooms SET host_user_id=$2 WHERE id=$1 AND host_user_id=$3
		AND EXISTS (SELECT 1 FROM room_players WHERE room_id=$1 AND user_id=$2)`, roomID, newHost, ht.hostID)
	if err == nil && tag.RowsAffected() > 0 {
		s.broadcastRoom(ctx, roomID)
	}
}
