package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log"
	"os"
	"path/filepath"
	"sync"
	"time"
)

const (
	adminRole   = "admin"
	channelRole = "channel"
	clientRole  = "customer"
	maxBalance  = 1000000000
)

type account struct {
	ID       string `json:"id"`
	Username string `json:"username"`
	Name     string `json:"name"`
	Role     string `json:"role"`
	Parent   string `json:"parent,omitempty"`
	Balance  int    `json:"balance"`
	Disabled bool   `json:"disabled"`
}

type storedAccount struct {
	account
	Password string `json:"password"`
}

type room struct {
	ID         string    `json:"id"`
	Owner      string    `json:"owner"`
	Name       string    `json:"name"`
	Product    string    `json:"product"`
	Facts      string    `json:"facts"`
	Voice      string    `json:"voice"`
	Mode       string    `json:"mode"`
	Interval   int       `json:"interval"`
	Status     string    `json:"status"`
	Reason     string    `json:"reason,omitempty"`
	Started    time.Time `json:"started"`
	LiveSince  time.Time `json:"liveSince,omitzero"`
	LiveMillis int64     `json:"liveMillis"`
	Sessions   int       `json:"sessions"`
	NextSeq    int       `json:"nextSeq"`
	FirstSeq   int       `json:"firstSeq"`
}

func (r room) liveMillisAt(now time.Time) int64 {
	if r.LiveSince.IsZero() || now.Before(r.LiveSince) {
		return r.LiveMillis
	}
	return r.LiveMillis + now.Sub(r.LiveSince).Milliseconds()
}

func (r *room) closeLivePeriod(now time.Time) {
	r.LiveMillis = r.liveMillisAt(now)
	r.LiveSince = time.Time{}
}

type segment struct {
	Seq     int       `json:"seq"`
	Text    string    `json:"text"`
	Created time.Time `json:"created"`
	Audio   bool      `json:"audio"`
}

type entry struct {
	ID     string    `json:"id"`
	At     time.Time `json:"at"`
	Kind   string    `json:"kind"`
	Actor  string    `json:"actor"`
	From   string    `json:"from,omitempty"`
	To     string    `json:"to,omitempty"`
	Room   string    `json:"room,omitempty"`
	Amount int       `json:"amount"`
}

type state struct {
	Accounts       map[string]storedAccount `json:"accounts"`
	Rooms          map[string]room          `json:"rooms"`
	Segments       map[string][]segment     `json:"segments"`
	Ledger         []entry                  `json:"ledger"`
	TransferKeys   map[string]entry         `json:"transferKeys"`
	BlockedWords   []string                 `json:"blockedWords"`
	Pronunciations map[string]string        `json:"pronunciations"`
}

type store struct {
	mu   sync.Mutex
	dir  string
	data state
}

func openStore(dir, username, password string) (*store, error) {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	s := &store{dir: dir}
	contents, err := os.ReadFile(filepath.Join(dir, "state.json"))
	if errors.Is(err, os.ErrNotExist) {
		if !validUsername(username) || len(password) < 12 || len(password) > 128 {
			return nil, errors.New("首次启动请设置 LIVE_ADMIN_USER 和 12–128 字节的 LIVE_ADMIN_PASSWORD")
		}
		root := storedAccount{
			account:  account{ID: randomID(), Username: username, Name: "管理员", Role: adminRole},
			Password: hashPassword(password),
		}
		s.data = state{
			Accounts: map[string]storedAccount{root.ID: root},
			Rooms:    make(map[string]room), Segments: make(map[string][]segment),
			TransferKeys: make(map[string]entry), Pronunciations: make(map[string]string),
		}
		return s, s.save(s.data)
	}
	if err != nil {
		return nil, err
	}
	if err = json.Unmarshal(contents, &s.data); err != nil {
		return nil, err
	}
	if len(s.data.Accounts) == 0 || s.data.Rooms == nil || s.data.Segments == nil || s.data.TransferKeys == nil {
		return nil, errors.New("数据文件缺少必需字段")
	}
	changed := false
	for id, value := range s.data.Rooms {
		if value.Status == "live" || value.Status == "paused" {
			value.Status, value.Reason = "stopped", "服务重启，请重新启动播报"
			history := s.data.Segments[id]
			last := time.Time{}
			if len(history) != 0 {
				last = history[len(history)-1].Created
			}
			value.closeLivePeriod(last)
			s.data.Rooms[id] = value
			changed = true
		}
	}
	if changed {
		err = s.save(s.data)
	}
	return s, err
}

// Call with the store locked. A failed write leaves the in-memory state intact.
func (s *store) change(update func(*state) error) error {
	previous := s.data
	next := previous
	next.Accounts = cloneMap(previous.Accounts)
	next.Rooms = cloneMap(previous.Rooms)
	next.Segments = cloneMap(previous.Segments)
	next.TransferKeys = cloneMap(previous.TransferKeys)
	next.Ledger = append([]entry(nil), previous.Ledger...)
	if err := update(&next); err != nil {
		return err
	}
	if err := s.save(next); err != nil {
		log.Printf("persist state: %v", err)
		return apiError{500, "写入数据失败"}
	}
	s.data = next
	return nil
}

func cloneMap[K comparable, V any](source map[K]V) map[K]V {
	result := make(map[K]V, len(source))
	for key, value := range source {
		result[key] = value
	}
	return result
}

func (s *store) save(next state) error {
	content, err := json.Marshal(next)
	if err != nil {
		return err
	}
	return writeFile(filepath.Join(s.dir, "state.json"), content)
}

func writeFile(path string, content []byte) error {
	file, err := os.CreateTemp(filepath.Dir(path), ".write-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	defer file.Close()
	if _, err = file.Write(content); err != nil {
		return err
	}
	if err = file.Sync(); err != nil {
		return err
	}
	if err = file.Close(); err != nil {
		return err
	}
	return os.Rename(file.Name(), path)
}

func randomID() string {
	value := make([]byte, 24)
	if _, err := io.ReadFull(rand.Reader, value); err != nil {
		panic(err)
	}
	return hex.EncodeToString(value)
}
