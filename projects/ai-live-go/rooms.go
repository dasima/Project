package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

const segmentRetention = 32

type roomInput struct {
	Name, Product, Facts, Voice, Mode string
	Interval                          int
}

func (input roomInput) configure(item room) (room, error) {
	input.Name = strings.TrimSpace(input.Name)
	input.Product = strings.TrimSpace(input.Product)
	input.Voice = strings.TrimSpace(input.Voice)
	if input.Voice == "" {
		input.Voice = env("LIVE_DEFAULT_VOICE", "alloy")
	}
	if input.Name == "" || utf8.RuneCountInString(input.Name) > 60 ||
		input.Product == "" || utf8.RuneCountInString(input.Product) > 100 ||
		utf8.RuneCountInString(input.Facts) > 3000 || len(input.Voice) > 100 ||
		input.Interval < 5 || input.Interval > 300 || (input.Mode != "speech" && input.Mode != "prompt") {
		return room{}, apiError{400, "请检查房间名称、商品资料、音色、模式和播报间隔（5–300 秒）"}
	}
	item.Name, item.Product, item.Facts = input.Name, input.Product, strings.TrimSpace(input.Facts)
	item.Voice, item.Mode, item.Interval = input.Voice, input.Mode, input.Interval
	return item, nil
}

func (s *server) rooms(w http.ResponseWriter, r *http.Request, actor account) error {
	s.store.mu.Lock()
	defer s.store.mu.Unlock()
	result := make([]room, 0)
	for _, item := range s.store.data.Rooms {
		if manages(actor, s.store.data.Accounts[item.Owner].account) {
			result = append(result, item)
		}
	}
	slices.SortFunc(result, func(a, b room) int { return strings.Compare(a.Name, b.Name) })
	respond(w, 200, result)
	return nil
}

func (s *server) createRoom(w http.ResponseWriter, r *http.Request, actor account) error {
	if actor.Role != clientRole {
		return apiError{403, "请使用客户账号创建直播间"}
	}
	var input roomInput
	if err := readJSON(w, r, &input); err != nil {
		return err
	}
	item, err := input.configure(room{ID: randomID(), Owner: actor.ID, Status: "stopped", NextSeq: 1, FirstSeq: 1})
	if err != nil {
		return err
	}
	s.store.mu.Lock()
	defer s.store.mu.Unlock()
	if err := s.active(actor); err != nil {
		return err
	}
	err = s.store.change(func(data *state) error {
		data.Rooms[item.ID] = item
		return nil
	})
	if err == nil {
		respond(w, 201, item)
	}
	return err
}

func (s *server) editRoom(w http.ResponseWriter, r *http.Request, actor account) error {
	var input roomInput
	if err := readJSON(w, r, &input); err != nil {
		return err
	}
	s.store.mu.Lock()
	defer s.store.mu.Unlock()
	if err := s.active(actor); err != nil {
		return err
	}
	item := s.store.data.Rooms[r.PathValue("id")]
	if item.Owner != actor.ID {
		return apiError{404, "直播间不存在"}
	}
	if item.Status == "live" || item.Status == "paused" {
		return apiError{409, "请结束本轮播报后编辑"}
	}
	item, err := input.configure(item)
	if err != nil {
		return err
	}
	err = s.store.change(func(data *state) error {
		data.Rooms[item.ID] = item
		return nil
	})
	if err == nil {
		respond(w, 200, item)
	}
	return err
}

type roomView struct {
	room
	Segments []segment `json:"segments"`
	Balance  int       `json:"balance"`
}

func (s *server) roomView(w http.ResponseWriter, r *http.Request, actor account) error {
	s.store.mu.Lock()
	defer s.store.mu.Unlock()
	data := s.store.data
	item := data.Rooms[r.PathValue("id")]
	owner := data.Accounts[item.Owner]
	if item.ID == "" || !manages(actor, owner.account) {
		return apiError{404, "直播间不存在"}
	}
	segments := data.Segments[item.ID]
	first := 0
	for first < len(segments) && segments[first].Seq < item.FirstSeq {
		first++
	}
	respond(w, 200, roomView{item, segments[first:], owner.Balance})
	return nil
}

func (s *server) command(w http.ResponseWriter, r *http.Request, actor account) error {
	var input struct{ Action string }
	if err := readJSON(w, r, &input); err != nil {
		return err
	}
	s.store.mu.Lock()
	defer s.store.mu.Unlock()
	if err := s.active(actor); err != nil {
		return err
	}
	item := s.store.data.Rooms[r.PathValue("id")]
	if item.Owner != actor.ID {
		return apiError{404, "直播间不存在"}
	}
	now := time.Now().UTC()
	switch input.Action {
	case "start":
		if item.Status == "live" {
			respond(w, 200, item)
			return nil
		}
		if item.Status == "paused" {
			return apiError{409, "请点击继续或结束当前会话"}
		}
		item.FirstSeq, item.Started = item.NextSeq, now
		item.Sessions++
	case "resume":
		if item.Status != "paused" {
			return apiError{409, "仅暂停中的会话可以继续"}
		}
	case "pause":
		if item.Status != "live" {
			return apiError{409, "仅播报中的会话可以暂停"}
		}
		item.closeLivePeriod(now)
		item.Status, item.Reason = "paused", ""
	case "stop":
		item.closeLivePeriod(now)
		item.Status, item.Reason = "stopped", ""
	default:
		return apiError{400, "会话操作无效"}
	}
	run := input.Action == "start" || input.Action == "resume"
	if run {
		if s.store.data.Accounts[actor.ID].Balance < 1 {
			return apiError{409, "余额不足，请先分配算力"}
		}
		if s.workers[item.ID] != nil {
			return apiError{409, "上一轮生成正在结束，请稍后重试"}
		}
		if len(s.workers) >= s.maxRooms {
			return apiError{409, "播报路数已达上限，请稍后重试"}
		}
		item.LiveSince = now
		item.Status, item.Reason = "live", ""
	}
	if err := s.store.change(func(data *state) error {
		data.Rooms[item.ID] = item
		return nil
	}); err != nil {
		return err
	}
	if run {
		ctx, cancel := context.WithCancel(context.Background())
		worker := &roomWorker{cancel: cancel}
		s.workers[item.ID] = worker
		go s.runRoom(ctx, item.ID)
	} else {
		s.cancelWorker(item.ID)
	}
	respond(w, 200, item)
	return nil
}

type roomWorker struct {
	cancel context.CancelFunc
}

func (s *server) cancelWorker(id string) {
	if worker := s.workers[id]; worker != nil {
		worker.cancel()
	}
}

func (s *server) runRoom(ctx context.Context, id string) {
	defer func() {
		s.store.mu.Lock()
		defer s.store.mu.Unlock()
		s.cancelWorker(id)
		delete(s.workers, id)
	}()
	for {
		delay, err := s.produce(ctx, id)
		if ctx.Err() != nil {
			return
		}
		if err != nil {
			s.endFailedRoom(ctx, id, err)
			return
		}
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
	}
}

var errBalance = errors.New("算力余额已用完")
var errScript = errors.New("生成的话术未通过长度或禁词校验")

func (s *server) produce(ctx context.Context, id string) (time.Duration, error) {
	s.store.mu.Lock()
	data := s.store.data
	item := data.Rooms[id]
	owner := data.Accounts[item.Owner]
	s.store.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	if owner.Balance < 1 {
		return 0, errBalance
	}
	script, err := s.provider.generate(ctx, item)
	if err != nil {
		return 0, err
	}
	if count := utf8.RuneCountInString(script); count == 0 || count > 200 {
		return 0, errScript
	}
	if blocked(script, data.BlockedWords) {
		return 0, errScript
	}
	var audio []byte
	if item.Mode == "speech" && !s.demo {
		spoken := pronounce(script, data.Pronunciations)
		if utf8.RuneCountInString(spoken) > 400 || blocked(spoken, data.BlockedWords) {
			return 0, errScript
		}
		audio, err = s.provider.synthesize(ctx, spoken, item.Voice)
		if err != nil {
			return 0, err
		}
	}
	if err := s.publish(ctx, item, script, audio); err != nil {
		return 0, err
	}
	return time.Duration(item.Interval) * time.Second, nil
}

func blocked(text string, words []string) bool {
	text = strings.ToLower(text)
	for _, word := range words {
		if strings.Contains(text, strings.ToLower(word)) {
			return true
		}
	}
	return false
}

func pronounce(text string, rules map[string]string) string {
	words := make([]string, 0, len(rules))
	for word := range rules {
		words = append(words, word)
	}
	slices.SortFunc(words, func(a, b string) int {
		if len(a) != len(b) {
			return len(b) - len(a)
		}
		return strings.Compare(a, b)
	})
	pairs := make([]string, 0, len(words)*2)
	for _, word := range words {
		pairs = append(pairs, word, rules[word])
	}
	return strings.NewReplacer(pairs...).Replace(text)
}

func (s *server) publish(ctx context.Context, item room, script string, audio []byte) error {
	s.store.mu.Lock()
	defer s.store.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	current := s.store.data.Rooms[item.ID]
	if current.Status != "live" || current.NextSeq != item.NextSeq {
		return context.Canceled
	}
	owner := s.store.data.Accounts[item.Owner]
	if owner.Balance < 1 {
		return errBalance
	}
	created := time.Now().UTC()
	record := segment{Seq: item.NextSeq, Text: script, Created: created, Audio: len(audio) > 0}
	path := s.audioPath(item.ID, record.Seq)
	if record.Audio {
		if err := writeFile(path, audio); err != nil {
			return err
		}
	}
	var expired segment
	err := s.store.change(func(data *state) error {
		owner.Balance--
		data.Accounts[item.Owner] = owner
		current.NextSeq++
		data.Rooms[item.ID] = current
		history := data.Segments[item.ID]
		if len(history) >= segmentRetention {
			expired, history = history[0], history[1:]
		}
		data.Segments[item.ID] = append(append([]segment(nil), history...), record)
		data.Ledger = append(data.Ledger, entry{
			ID: randomID(), At: created, Actor: item.Owner, From: item.Owner, Room: item.ID,
			Kind: "usage", Amount: 1,
		})
		return nil
	})
	if err != nil && record.Audio {
		s.removeAudio(path)
	}
	if err == nil && expired.Audio {
		s.removeAudio(s.audioPath(item.ID, expired.Seq))
	}
	return err
}

func (s *server) removeAudio(path string) {
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		log.Printf("remove expired audio: %v", err)
	}
}

func (s *server) endFailedRoom(ctx context.Context, id string, failure error) {
	s.store.mu.Lock()
	defer s.store.mu.Unlock()
	item := s.store.data.Rooms[id]
	if ctx.Err() != nil || item.Status != "live" {
		return
	}
	item.closeLivePeriod(time.Now())
	switch {
	case errors.Is(failure, errBalance), errors.Is(failure, errScript):
		item.Status, item.Reason = "stopped", failure.Error()
	default:
		log.Printf("room %s: %v", id, failure)
		item.Status, item.Reason = "stopped", "生成或语音服务暂时不可用，请重试"
	}
	if err := s.store.change(func(data *state) error {
		data.Rooms[id] = item
		return nil
	}); err != nil {
		// Keep the controls truthful if the filesystem becomes unwritable.
		s.store.data.Rooms[id] = item
	}
}

func (s *server) audioPath(id string, seq int) string {
	return filepath.Join(s.store.dir, fmt.Sprintf("audio-%s-%d.mp3", id, seq))
}

func (s *server) audio(w http.ResponseWriter, r *http.Request, actor account) error {
	seq, err := strconv.Atoi(r.PathValue("seq"))
	if err != nil || seq < 1 {
		return apiError{404, "音频不存在"}
	}
	s.store.mu.Lock()
	data := s.store.data
	item := data.Rooms[r.PathValue("id")]
	exists := item.ID != "" && manages(actor, data.Accounts[item.Owner].account) &&
		slices.ContainsFunc(data.Segments[item.ID], func(part segment) bool { return part.Seq == seq && part.Audio })
	s.store.mu.Unlock()
	if !exists {
		return apiError{404, "音频不存在"}
	}
	file, err := os.Open(s.audioPath(item.ID, seq))
	if errors.Is(err, os.ErrNotExist) {
		return apiError{404, "音频已过期"}
	}
	if err != nil {
		return err
	}
	defer file.Close()
	w.Header().Set("Content-Type", "audio/mpeg")
	http.ServeContent(w, r, "segment.mp3", time.Time{}, file)
	return nil
}
