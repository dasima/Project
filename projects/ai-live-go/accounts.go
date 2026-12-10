package main

import (
	"net/http"
	"slices"
	"strings"
	"time"
	"unicode/utf8"
)

func (s *server) me(w http.ResponseWriter, r *http.Request, actor account) error {
	respond(w, 200, struct {
		account
		Demo bool `json:"demo"`
	}{actor, s.demo})
	return nil
}

func (s *server) accounts(w http.ResponseWriter, r *http.Request, actor account) error {
	s.store.mu.Lock()
	defer s.store.mu.Unlock()
	result := make([]account, 0)
	for _, user := range s.store.data.Accounts {
		if manages(actor, user.account) {
			result = append(result, user.account)
		}
	}
	slices.SortFunc(result, func(a, b account) int { return strings.Compare(a.Username, b.Username) })
	respond(w, 200, result)
	return nil
}

func (s *server) createAccount(w http.ResponseWriter, r *http.Request, actor account) error {
	if actor.Role == clientRole {
		return apiError{403, "没有开户权限"}
	}
	var input struct{ Username, Password, Name, Role, Parent string }
	if err := readJSON(w, r, &input); err != nil {
		return err
	}
	input.Name = strings.TrimSpace(input.Name)
	if !validUsername(input.Username) || input.Name == "" || utf8.RuneCountInString(input.Name) > 60 ||
		len(input.Password) < 12 || len(input.Password) > 128 {
		return apiError{400, "请填写有效账号、名称和 12–128 字节的密码"}
	}
	if actor.Role == channelRole {
		input.Role, input.Parent = clientRole, actor.ID
	}
	if input.Role != clientRole && (input.Role != channelRole || input.Parent != "") {
		return apiError{400, "请选择客户或渠道角色"}
	}
	created := storedAccount{
		account: account{ID: randomID(), Username: input.Username, Name: input.Name,
			Role: input.Role, Parent: input.Parent},
		Password: hashPassword(input.Password),
	}
	s.store.mu.Lock()
	defer s.store.mu.Unlock()
	if err := s.active(actor); err != nil {
		return err
	}
	err := s.store.change(func(data *state) error {
		if input.Parent != "" {
			parent := data.Accounts[input.Parent]
			if parent.Role != channelRole || parent.Disabled {
				return apiError{400, "请选择有效的渠道"}
			}
		}
		for _, user := range data.Accounts {
			if strings.EqualFold(user.Username, input.Username) {
				return apiError{409, "账号已存在"}
			}
		}
		data.Accounts[created.ID] = created
		return nil
	})
	if err == nil {
		respond(w, 201, created.account)
	}
	return err
}

func (s *server) changeAccount(w http.ResponseWriter, r *http.Request, actor account) error {
	if actor.Role == clientRole {
		return apiError{403, "没有账号管理权限"}
	}
	id := r.PathValue("id")
	var input struct {
		Disabled *bool
		Password string
	}
	if err := readJSON(w, r, &input); err != nil {
		return err
	}
	if input.Disabled == nil && input.Password == "" {
		return apiError{400, "请提供账号状态或新密码"}
	}
	encoded := ""
	if input.Password != "" {
		if len(input.Password) < 12 || len(input.Password) > 128 {
			return apiError{400, "密码须为 12–128 字节"}
		}
		encoded = hashPassword(input.Password)
	}
	s.store.mu.Lock()
	defer s.store.mu.Unlock()
	if err := s.active(actor); err != nil {
		return err
	}
	target, found := s.store.data.Accounts[id]
	if !found || !manages(actor, target.account) || target.Role == adminRole || target.ID == actor.ID {
		return apiError{404, "账号不存在"}
	}
	if input.Disabled != nil {
		target.Disabled = *input.Disabled
	}
	if encoded != "" {
		target.Password = encoded
	}
	err := s.store.change(func(data *state) error {
		data.Accounts[id] = target
		if target.Disabled {
			now := time.Now()
			for key, live := range data.Rooms {
				if live.Owner == id && (live.Status == "live" || live.Status == "paused") {
					live.closeLivePeriod(now)
					live.Status, live.Reason = "stopped", "账号已停用"
					data.Rooms[key] = live
				}
			}
		}
		return nil
	})
	if err != nil {
		return err
	}
	if target.Disabled || encoded != "" {
		for token, login := range s.sessions {
			if login.Account == id {
				delete(s.sessions, token)
			}
		}
	}
	if target.Disabled {
		for key, live := range s.store.data.Rooms {
			if live.Owner == id {
				s.cancelWorker(key)
			}
		}
	}
	respond(w, 200, target.account)
	return nil
}

func (s *server) transfer(w http.ResponseWriter, r *http.Request, actor account) error {
	if actor.Role == clientRole {
		return apiError{403, "没有算力分配权限"}
	}
	var input struct {
		To     string
		Amount int
		Key    string
	}
	if err := readJSON(w, r, &input); err != nil {
		return err
	}
	if input.Amount < 1 || input.Amount > maxBalance || len(input.Key) < 8 || len(input.Key) > 100 {
		return apiError{400, "请填写有效的点数和请求编号"}
	}
	s.store.mu.Lock()
	defer s.store.mu.Unlock()
	if err := s.active(actor); err != nil {
		return err
	}
	key := actor.ID + ":" + input.Key
	if previous, found := s.store.data.TransferKeys[key]; found {
		if previous.To != input.To || previous.Amount != input.Amount {
			return apiError{409, "该请求编号已用于另一笔算力分配"}
		}
		respond(w, 200, previous)
		return nil
	}
	result := entry{ID: randomID(), At: time.Now().UTC(), Kind: "grant", Actor: actor.ID, To: input.To, Amount: input.Amount}
	err := s.store.change(func(data *state) error {
		target := data.Accounts[input.To]
		if target.ID == "" || target.Role == adminRole || !manages(actor, target.account) || target.ID == actor.ID {
			return apiError{404, "目标账号不存在"}
		}
		if target.Disabled {
			return apiError{409, "目标账号已停用"}
		}
		if target.Balance > maxBalance-input.Amount {
			return apiError{409, "目标余额超过上限"}
		}
		if actor.Role == channelRole {
			source := data.Accounts[actor.ID]
			if source.Balance < input.Amount {
				return apiError{409, "渠道算力余额不足"}
			}
			source.Balance -= input.Amount
			data.Accounts[source.ID] = source
			result.From, result.Kind = source.ID, "transfer"
		}
		target.Balance += input.Amount
		data.Accounts[target.ID] = target
		data.TransferKeys[key] = result
		data.Ledger = append(data.Ledger, result)
		return nil
	})
	if err == nil {
		respond(w, 201, result)
	}
	return err
}

func ledgerVisible(data state, actor account, item entry) bool {
	return actor.Role == adminRole ||
		(item.From != "" && manages(actor, data.Accounts[item.From].account)) ||
		(item.To != "" && manages(actor, data.Accounts[item.To].account))
}

func (s *server) ledger(w http.ResponseWriter, r *http.Request, actor account) error {
	s.store.mu.Lock()
	defer s.store.mu.Unlock()
	result := make([]entry, 0)
	data := s.store.data
	for index := len(data.Ledger) - 1; index >= 0 && len(result) < 100; index-- {
		if item := data.Ledger[index]; ledgerVisible(data, actor, item) {
			result = append(result, item)
		}
	}
	respond(w, 200, result)
	return nil
}

func (s *server) stats(w http.ResponseWriter, r *http.Request, actor account) error {
	s.store.mu.Lock()
	defer s.store.mu.Unlock()
	result := map[string]int64{
		"customers": 0, "channels": 0, "rooms": 0, "liveRooms": 0,
		"segments": 0, "creditsUsed": 0, "sessions": 0, "liveSeconds": 0,
	}
	data := s.store.data
	for _, user := range data.Accounts {
		if !manages(actor, user.account) {
			continue
		}
		switch user.Role {
		case clientRole:
			result["customers"]++
		case channelRole:
			result["channels"]++
		}
	}
	now := time.Now()
	var liveMillis int64
	for _, item := range data.Rooms {
		if manages(actor, data.Accounts[item.Owner].account) {
			result["rooms"]++
			result["sessions"] += int64(item.Sessions)
			liveMillis += item.liveMillisAt(now)
			if item.Status == "live" {
				result["liveRooms"]++
			}
		}
	}
	for _, item := range data.Ledger {
		if item.Kind == "usage" && ledgerVisible(data, actor, item) {
			result["creditsUsed"] += int64(item.Amount)
			result["segments"]++
		}
	}
	result["liveSeconds"] = liveMillis / 1000
	respond(w, 200, result)
	return nil
}

func (s *server) rules(w http.ResponseWriter, r *http.Request, actor account) error {
	if actor.Role != adminRole {
		return apiError{403, "没有内容规则管理权限"}
	}
	type contentRules struct {
		BlockedWords   []string          `json:"blockedWords"`
		Pronunciations map[string]string `json:"pronunciations"`
	}
	s.store.mu.Lock()
	defer s.store.mu.Unlock()
	if err := s.active(actor); err != nil {
		return err
	}
	if r.Method == http.MethodPut {
		var input contentRules
		if err := readJSON(w, r, &input); err != nil {
			return err
		}
		if len(input.BlockedWords) > 100 || len(input.Pronunciations) > 100 {
			return apiError{400, "每类规则最多 100 项"}
		}
		for index, word := range input.BlockedWords {
			word = strings.TrimSpace(word)
			if word == "" || utf8.RuneCountInString(word) > 80 {
				return apiError{400, "屏蔽词须为 1–80 个字符"}
			}
			input.BlockedWords[index] = word
		}
		for word, replacement := range input.Pronunciations {
			if strings.TrimSpace(word) == "" || strings.TrimSpace(replacement) == "" ||
				utf8.RuneCountInString(word) > 80 || utf8.RuneCountInString(replacement) > 80 {
				return apiError{400, "原词和替换词须为 1–80 个字符"}
			}
		}
		if err := s.store.change(func(data *state) error {
			data.BlockedWords, data.Pronunciations = input.BlockedWords, input.Pronunciations
			return nil
		}); err != nil {
			return err
		}
	}
	respond(w, 200, contentRules{s.store.data.BlockedWords, s.store.data.Pronunciations})
	return nil
}
