package gateway

import (
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"maps"
	"net"
	"net/url"
	"strconv"
	"time"

	"github.com/voorz/mtapi/internal/ws"
)

var errReceipt = errors.New("invalid or missing Stage 7 financial receipt")

const (
	liveScope    = "investor-live"
	historyScope = "investor-history"
	replayScope  = "investor-replay"
)

type financialReceipt struct {
	Type       string `json:"type"`
	Stamp      int64  `json:"captured_at_ms"`
	Connection string `json:"connection_id"`
	Epoch      int64  `json:"epoch"`
	Sequence   *int64 `json:"seq"`
	EventID    string `json:"event_id"`
}

func (b *backend) openFinancial(ctx context.Context, expected identity, scope, permit string) (*ws.Conn, int64, error) {
	origin, err := url.Parse(b.origin)
	if err != nil {
		return nil, 0, errBackend
	}
	port := origin.Port()
	if port == "" {
		port = "443"
	}
	client, err := ws.Dial(ctx, net.JoinHostPort(origin.Hostname(), port), "/api/v1/ws/account-monitor", ws.Options{
		Authority: origin.Host, TLSConfig: b.tls, Origin: b.origin, Timeout: 5 * time.Second,
		Authorization: "Bearer " + permit, Scope: scope, Text: true, ReadLimit: 4096,
	})
	if err != nil {
		return nil, 0, errBackend
	}
	reply, err := readReceipt(ctx, client)
	if err != nil || reply.Type != "resume" || reply.Epoch != expected.Epoch || reply.Sequence == nil || *reply.Sequence < 0 {
		client.Close()
		return nil, 0, errReceipt
	}
	return client, *reply.Sequence, nil
}

func readReceipt(ctx context.Context, client *ws.Conn) (financialReceipt, error) {
	var receipt financialReceipt
	ctx, stop := context.WithTimeout(ctx, 8*time.Second)
	defer stop()
	raw, err := client.Recv(ctx)
	if err != nil || len(raw) > 4096 || json.Unmarshal(raw, &receipt) != nil {
		return receipt, errReceipt
	}
	return receipt, nil
}

func sendFinancial(ctx context.Context, client *ws.Conn, frame object) error {
	raw, err := canonicalJSON(frame)
	if err != nil || len(raw) > maxFinancialFrame {
		return errFinancial
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	stop := context.AfterFunc(ctx, func() { _ = client.Close() })
	defer stop()
	if client.Send(raw) != nil {
		return errBackend
	}
	return nil
}

type liveDelivery struct {
	backend *backend
	client  *ws.Conn
}

func (d *liveDelivery) close() {
	if d.client != nil {
		d.client.Close()
		d.client = nil
	}
}

func (d *liveDelivery) publish(ctx context.Context, expected identity, permit string, body object, stamp int64) error {
	if d.client == nil {
		client, _, err := d.backend.openFinancial(ctx, expected, liveScope, permit)
		if err != nil {
			return err
		}
		d.client = client
	} else {
		err := sendFinancial(ctx, d.client, object{"type": "session.renew", "permit": permit})
		if err != nil {
			d.close()
			return err
		}
		receipt, err := readReceipt(ctx, d.client)
		if err != nil || receipt.Type != "renewed" || receipt.Epoch != expected.Epoch {
			d.close()
			return errReceipt
		}
	}
	frame := maps.Clone(body)
	frame["connection_id"], frame["epoch"] = expected.Connection, expected.Epoch
	if err := sendFinancial(ctx, d.client, frame); err != nil {
		d.close()
		return err
	}
	reply, err := readReceipt(ctx, d.client)
	if err != nil || reply.Type != "state.accepted" || reply.Stamp != stamp {
		d.close()
		return errReceipt
	}
	return nil
}

type pendingHistory struct {
	Connection string            `json:"connection_id"`
	Epoch      int64             `json:"epoch"`
	WindowEnd  int64             `json:"window_end"`
	Pages      []json.RawMessage `json:"pages"`
	Manifest   json.RawMessage   `json:"manifest"`
	Proof      string            `json:"proof"`
	Index      int               `json:"index"`
	NextSeq    int64             `json:"next_seq"`
}

func (p *pendingHistory) replay(ctx context.Context, b *backend, expected identity, permit string,
	allowed func() bool, spool *historySpool,
) error {
	socket, cursor, err := b.openFinancial(ctx, expected, replayScope, permit)
	if err != nil {
		return err
	}
	defer socket.Close()
	if p.NextSeq == 0 {
		if cursor == 1<<63-1 {
			return errReceipt
		}
		position := *p
		position.NextSeq = cursor + 1
		if err := spool.save(expected, &position); err != nil {
			return err
		}
		*p = position
	}
	// Resume may be one receipt ahead when the last ACK was lost. Send
	// the original sequence and event ID again and require its receipt.
	if cursor < p.NextSeq-1 || cursor > p.NextSeq || p.Index == len(p.Pages) && cursor != p.NextSeq-1 {
		return errReceipt
	}
	for p.Index < len(p.Pages) {
		if !allowed() || ctx.Err() != nil || p.NextSeq == 1<<63-1 {
			return errReceipt
		}
		var page map[string]json.RawMessage
		if json.Unmarshal(p.Pages[p.Index], &page) != nil {
			return errFinancial
		}
		frame := make(object, len(page)+8)
		for key, value := range page {
			frame[key] = value
		}
		event := sha256.Sum256([]byte(p.Proof + ":" + strconv.Itoa(p.Index)))
		eventID := hex.EncodeToString(event[:])
		frame["type"], frame["schema_version"] = "deals.batch", 1
		frame["connection_id"], frame["epoch"], frame["seq"] = expected.Connection, expected.Epoch, p.NextSeq
		frame["capture_proof"], frame["manifest"], frame["page_index"], frame["event_id"] = p.Proof, p.Manifest, p.Index, eventID
		if err := sendFinancial(ctx, socket, frame); err != nil {
			return err
		}
		ack, err := readReceipt(ctx, socket)
		if err != nil || ack.Type != "ack" || ack.Connection != expected.Connection || ack.Epoch != expected.Epoch ||
			ack.Sequence == nil || *ack.Sequence != p.NextSeq || ack.EventID != eventID {
			return errReceipt
		}
		position := *p
		position.Index++
		position.NextSeq++
		if err := spool.save(expected, &position); err != nil {
			return err
		}
		*p = position
	}
	return spool.clear(expected)
}

func (w *Supervisor) financialVerifier() *verifier {
	if w.verifier == nil || len(w.cfg.key) != ed25519.PrivateKeySize ||
		w.cfg.key.Public().(ed25519.PublicKey).Equal(w.verifier.key) {
		return nil
	}
	return w.verifier
}
