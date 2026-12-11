package mtapi

import (
	"slices"
	"sync"
	"time"

	"github.com/voorz/mtapi/internal/wire"
)

const wireTraceLimit = 32
const startupTraceLimit = 16
const commandTraceLimit = 64

// FrameObservation contains protocol metadata only. Payloads are never retained.
type FrameObservation struct {
	Sequence   uint64 `json:"sequence"`
	ElapsedMS  int64  `json:"elapsed_ms"`
	Direction  string `json:"direction"`
	Command    uint16 `json:"command"`
	FrameBytes int    `json:"frame_bytes"`
	BodyBytes  int    `json:"body_bytes"`
	Response   bool   `json:"requested_reply"`
	Rejected   bool   `json:"nonzero_status"`
	Heartbeat  bool   `json:"heartbeat_echo,omitempty"`
	SystemBody string `json:"system_body_class,omitempty"`
}

type CommandObservation struct {
	Command uint16 `json:"command"`
	Sent    uint64 `json:"sent"`
	Replies uint64 `json:"replies"`
	Pushes  uint64 `json:"unsolicited"`
	Errors  uint64 `json:"nonzero_status"`
	Echoes  uint64 `json:"heartbeat_echoes,omitempty"`
}

type AccountWireTrace struct {
	Startup               []FrameObservation   `json:"startup_frames"`
	Recent                []FrameObservation   `json:"recent_frames"`
	Control               []FrameObservation   `json:"recent_non_quote_frames,omitempty"`
	Commands              []CommandObservation `json:"commands"`
	UnlistedCommandFrames uint64               `json:"unlisted_command_frames"`
}

type wireTrace struct {
	mu              sync.Mutex
	started         time.Time
	sequence        uint64
	startup         []FrameObservation
	items           [wireTraceLimit]FrameObservation
	control         *[wireTraceLimit]FrameObservation
	controlSequence uint64
	commands        map[uint16]CommandObservation
	unlisted        uint64
}

func (t *wireTrace) add(direction string, command uint16, frameSize, bodySize int, response, rejected bool) {
	t.record(direction, command, frameSize, bodySize, response, rejected, "")
}

func (t *wireTrace) receive(resp *wire.Response, frameSize int, response bool) {
	var systemBody string
	if resp.CmdID == wire.CmdSystem && len(resp.Body) == 4 {
		systemBody = "four_byte_nonzero"
		if resp.Body[0]|resp.Body[1]|resp.Body[2]|resp.Body[3] == 0 {
			systemBody = "four_byte_zero"
		}
	}
	t.record("rx", resp.CmdID, frameSize, len(resp.Body), response, resp.ResCode != 0, systemBody)
}

func (t *wireTrace) record(direction string, command uint16, frameSize, bodySize int, response, rejected bool, systemBody string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.sequence++
	echo := direction == "rx" && command == wire.CmdHeartbeat && !response && bodySize == 0 && !rejected
	frame := FrameObservation{t.sequence, time.Since(t.started).Milliseconds(), direction,
		command, frameSize, bodySize, response, rejected, echo, systemBody}
	if len(t.startup) < startupTraceLimit {
		t.startup = append(t.startup, frame)
	}
	t.items[(t.sequence-1)%wireTraceLimit] = frame
	if t.control != nil && command != wire.CmdQuotes {
		t.control[t.controlSequence%wireTraceLimit] = frame
		t.controlSequence++
	}
	count, ok := t.commands[command]
	if !ok && len(t.commands) == commandTraceLimit {
		t.unlisted++
		return
	}
	count.Command = command
	switch {
	case direction == "tx":
		count.Sent++
	case response:
		count.Replies++
	case echo:
		count.Echoes++
	default:
		count.Pushes++
	}
	if rejected {
		count.Errors++
	}
	t.commands[command] = count
}

func (c *Client) AccountTrace() AccountWireTrace {
	t := c.lastTrace.Load()
	if t == nil {
		return AccountWireTrace{}
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	count := min(t.sequence, wireTraceLimit)
	result := AccountWireTrace{Startup: slices.Clone(t.startup), Recent: make([]FrameObservation, 0, count),
		Commands: make([]CommandObservation, 0, len(t.commands)), UnlistedCommandFrames: t.unlisted}
	for i := t.sequence - count; i < t.sequence; i++ {
		result.Recent = append(result.Recent, t.items[i%wireTraceLimit])
	}
	if t.control != nil {
		for i := t.controlSequence - min(t.controlSequence, wireTraceLimit); i < t.controlSequence; i++ {
			result.Control = append(result.Control, t.control[i%wireTraceLimit])
		}
	}
	for _, command := range t.commands {
		result.Commands = append(result.Commands, command)
	}
	slices.SortFunc(result.Commands, func(a, b CommandObservation) int { return int(a.Command) - int(b.Command) })
	return result
}

// AccountChanges signals an account or position notification. The signal
// requests reconciliation; it carries no financial data or sequence claim.
func (c *Client) AccountChanges() <-chan struct{} { return c.accountChanges }

func (c *Client) signalAccountChange() {
	if c.accountChanges == nil {
		return
	}
	select {
	case c.accountChanges <- struct{}{}:
	default:
	}
}
