package mtapi

import (
	"context"
	"errors"
	"fmt"
)

// Diagnostic is safe to serialize. It contains no broker body, identity,
// endpoint, credentials or underlying transport error text.
type Diagnostic struct {
	Stage         string  `json:"stage"`
	Class         string  `json:"class"`
	Generation    uint64  `json:"generation,omitempty"`
	Command       *uint16 `json:"command,omitempty"`
	Expected      *uint16 `json:"expected_command,omitempty"`
	Status        *byte   `json:"status,omitempty"`
	FrameBytes    int     `json:"frame_bytes,omitempty"`
	DeclaredBytes *uint32 `json:"declared_bytes,omitempty"`
	Direction     *uint32 `json:"direction,omitempty"`
	BodyBytes     *int    `json:"body_bytes,omitempty"`
}

type diagnosticError struct {
	detail Diagnostic
	cause  error
}

func (e *diagnosticError) Error() string {
	return fmt.Sprintf("mtapi: %s: %s", e.detail.Stage, e.detail.Class)
}

func (e *diagnosticError) Unwrap() error { return e.cause }

func (d Diagnostic) failure(cause error) error {
	return &diagnosticError{detail: d, cause: cause}
}

// SafeDiagnostic classifies errors without copying any original messages.
func SafeDiagnostic(stage string, err error) Diagnostic {
	var protocol *diagnosticError
	if errors.As(err, &protocol) {
		return protocol.detail
	}
	class := "unavailable"
	switch {
	case errors.Is(err, context.Canceled):
		class = "cancelled"
	case errors.Is(err, context.DeadlineExceeded), errors.Is(err, ErrTimeout):
		class = "timeout"
	case errors.Is(err, ErrConnection), errors.Is(err, ErrClosed):
		class = "transport"
	case errors.Is(err, ErrLoginRejected):
		class = "login_rejected"
	}
	return Diagnostic{Stage: stage, Class: class}
}
