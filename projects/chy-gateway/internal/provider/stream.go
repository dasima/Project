package provider

import (
	"bufio"
	"bytes"
	"encoding/json"
	"io"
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
