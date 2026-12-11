package mtapi

import (
	"testing"
	"time"
)

func TestAccountTraceKeepsStartupAndCountsPastRingCapacity(t *testing.T) {
	trace := &wireTrace{started: time.Now(), commands: make(map[uint16]CommandObservation)}
	client := &Client{}
	client.lastTrace.Store(trace)
	trace.add("tx", 0, 80, 64, false, false)
	trace.add("rx", 0, 112, 98, true, false)
	trace.add("tx", 28, 936, 912, false, false)
	trace.add("rx", 14, 32, 13, false, true)
	for command := uint16(100); command < 100+commandTraceLimit; command++ {
		trace.add("rx", command, 32, 13, false, false)
	}
	result := client.AccountTrace()
	if len(result.Startup) != startupTraceLimit || result.Startup[0].Direction != "tx" ||
		result.Startup[2].Command != 28 || result.Startup[3].Sequence != 4 {
		t.Fatalf("startup trace changed: %+v", result.Startup)
	}
	if len(result.Recent) != wireTraceLimit || result.Recent[0].Sequence != 37 ||
		len(result.Commands) != commandTraceLimit || result.UnlistedCommandFrames != 3 {
		t.Fatalf("unexpected trace bounds: %+v", result)
	}
	if result.Commands[0] != (CommandObservation{Command: 0, Sent: 1, Replies: 1}) ||
		result.Commands[1] != (CommandObservation{Command: 14, Pushes: 1, Errors: 1}) {
		t.Fatalf("unexpected command counts: %+v", result.Commands[:2])
	}
}

func TestHeartbeatEchoIsNotAnUnsolicitedEvent(t *testing.T) {
	trace := &wireTrace{started: time.Now(), commands: make(map[uint16]CommandObservation)}
	trace.add("tx", 51, 24, 0, false, false)
	trace.add("rx", 51, 24, 0, false, false)
	trace.add("rx", 51, 24, 2, false, false)
	trace.add("rx", 15, 24, 4, false, false)
	if got := trace.commands[51]; got != (CommandObservation{Command: 51, Sent: 1, Echoes: 1, Pushes: 1}) {
		t.Fatalf("unexpected heartbeat classification: %+v", got)
	}
	if trace.commands[15].Pushes != 1 || !trace.startup[1].Heartbeat || trace.startup[2].Heartbeat {
		t.Fatal("only a successful empty heartbeat is an echo")
	}
}
