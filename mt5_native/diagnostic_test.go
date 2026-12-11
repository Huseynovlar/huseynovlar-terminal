package mtapi

import (
	"crypto/aes"
	"crypto/cipher"
	"encoding/binary"
	"encoding/json"
	"strings"
	"testing"

	"github.com/voorz/mtapi/internal/cryptox"
	"github.com/voorz/mtapi/internal/wire"
)

func TestDecodeBrokerResponseDirectionAndCiphertext(t *testing.T) {
	plain := []byte{0, 0, wire.CmdAuth, 0, 0}
	sealed, err := cryptox.AESEncrypt(cryptox.StaticKey, plain)
	if err != nil {
		t.Fatal(err)
	}
	makeResponse := func(ciphertext []byte) []byte {
		frame := wire.PackWire(ciphertext)
		binary.LittleEndian.PutUint32(frame[4:8], 0)
		return frame
	}
	s := &session{id: 4}
	resp, err := s.decodeMessage(makeResponse(sealed), cryptox.StaticKey, "handshake")
	if err != nil || resp.Generation != 4 || resp.CmdID != wire.CmdAuth || resp.ResCode != 0 {
		t.Fatalf("valid inbound response rejected: %v", err)
	}
	block, err := aes.NewCipher(cryptox.StaticKey)
	if err != nil {
		t.Fatal(err)
	}
	invalidPadding := make([]byte, aes.BlockSize)
	copy(invalidPadding, "secret-marker")
	cipher.NewCBCEncrypter(block, make([]byte, aes.BlockSize)).CryptBlocks(invalidPadding, invalidPadding)
	shortEnvelope, err := cryptox.AESEncrypt(cryptox.StaticKey, plain[:4])
	if err != nil {
		t.Fatal(err)
	}
	badLength := makeResponse(sealed)
	badLength[0]++
	badDirection := makeResponse(sealed)
	badDirection[4] = 2
	for class, frame := range map[string][]byte{
		"header_size":       make([]byte, 7),
		"payload_size":      badLength,
		"direction":         badDirection,
		"ciphertext":        makeResponse([]byte{3}),
		"padding":           makeResponse(invalidPadding),
		"response_envelope": makeResponse(shortEnvelope),
	} {
		t.Run(class, func(t *testing.T) {
			resp, err := s.decodeMessage(frame, cryptox.StaticKey, "handshake")
			got := SafeDiagnostic("unexpected", err)
			data, _ := json.Marshal(got)
			if resp != nil || err == nil || got.Class != class || got.Stage != "handshake" ||
				got.FrameBytes != len(frame) || got.Generation != 4 || strings.Contains(string(data), "secret-marker") {
				t.Fatalf("unexpected diagnostic: %s", data)
			}
		})
	}
	if resp, err := s.decodeMessage(wire.PackWire(sealed), cryptox.StaticKey, "read"); resp != nil ||
		SafeDiagnostic("unexpected", err).Class != "direction" {
		t.Fatal("accepted an outgoing direction on the receive path")
	}
}
