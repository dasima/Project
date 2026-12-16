package provider

import (
	"bufio"
	"bytes"
	"encoding/json"
	"io"
	"strings"
	"unicode/utf8"
)

const maxEvent = 1 << 20

// A scanner's record is a line, not an SSE event. Assemble multiline data,
// skip keep-alives, and require a complete, explicit success marker.
func events(rd io.Reader, handle func(string, []byte) (bool, error)) error {
	s := bufio.NewScanner(io.LimitReader(rd, maxResponse+1))
	s.Buffer(make([]byte, 32<<10), maxEvent)
	var data []byte
	var name string
	for s.Scan() {
		line := s.Bytes()
		if !utf8.Valid(line) {
			return ErrProtocol
		}
		if len(line) == 0 {
			if len(data) > 0 {
				done, err := handle(name, data[:len(data)-1])
				if err != nil || done {
					return err
				}
			}
			data = nil
			name = ""
			continue
		}
		field, val, _ := bytes.Cut(line, []byte(":"))
		val = bytes.TrimPrefix(val, []byte(" "))
		switch string(field) {
		case "event":
			name = string(val)
		case "data":
			if len(data)+len(val)+1 > maxEvent {
				return ErrProtocol
			}
			data = append(data, val...)
			data = append(data, '\n')
		}
	}
	if s.Err() != nil {
		return readError(s.Err())
	}
	return ErrProtocol
}
func sendEvent(emit func([]byte) error, kind string, v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return ErrProtocol
	}
	var payload []byte
	if kind != "" {
		payload = append(payload, "event: "+kind+"\n"...)
	}
	payload = append(payload, "data: "...)
	payload = append(payload, b...)
	return emit(append(payload, '\n', '\n'))
}

func chatStream(rd io.Reader, r Request, emit func([]byte) error) (Usage, error) {
	var result Usage
	var finished bool
	err := events(rd, func(name string, b []byte) (bool, error) {
		if name == "error" {
			return false, ErrUpstream
		}
		if strings.TrimSpace(string(b)) == "[DONE]" {
			if !result.Known {
				return false, ErrUsage
			}
			if !finished {
				return false, ErrProtocol
			}
			return true, nil
		}
		var evt chatResponse
		if json.Unmarshal(b, &evt) != nil || evt.Error != nil || len(evt.Choices) > 1 || result.Known {
			return false, ErrProtocol
		}
		if len(evt.Choices) == 1 {
			item := evt.Choices[0]
			if item.Index != 0 || item.Delta == nil || finished {
				return false, ErrProtocol
			}
			delta := map[string]string{}
			if item.Delta.Role != "" {
				if item.Delta.Role != "assistant" {
					return false, ErrProtocol
				}
				delta["role"] = "assistant"
			}
			if item.Delta.Content != nil {
				delta["content"] = *item.Delta.Content
			}
			if item.Finish != nil {
				if !allowedFinish(*item.Finish) {
					return false, ErrProtocol
				}
				finished = true
			}
			if len(delta) > 0 || finished {
				if err := sendEvent(emit, "", chunk(r, delta, item.Finish)); err != nil {
					return false, err
				}
			}
		}
		if evt.Usage != nil {
			if !finished {
				return false, ErrProtocol
			}
			u, err := evt.tokens()
			if err != nil {
				return false, err
			}
			result = u
			return false, sendEvent(emit, "", chatObject(r, []any{}, u))
		}
		if len(evt.Choices) == 0 {
			return false, ErrProtocol
		}
		return false, nil
	})
	return result, err
}
