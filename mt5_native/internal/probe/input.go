package probe

import (
	"bufio"
	"errors"
	"io"
	"os"
	"strconv"
	"strings"
)

var errInput = errors.New("provide demo account login and password on two lines of protected stdin")

// Credential accepts protected stdin only. In particular, it refuses a
// terminal where entry could echo and a regular file with broad permissions.
func Credential() (uint64, string, error) {
	info, err := os.Stdin.Stat()
	if err != nil || info.Mode()&os.ModeCharDevice != 0 ||
		info.Mode().IsRegular() && info.Mode().Perm()&0o077 != 0 {
		return 0, "", errInput
	}
	reader := bufio.NewReader(io.LimitReader(os.Stdin, 512))
	first, err := reader.ReadString('\n')
	if err != nil {
		return 0, "", errInput
	}
	login, err := strconv.ParseUint(strings.TrimSpace(first), 10, 64)
	if err != nil || login == 0 {
		return 0, "", errInput
	}
	password, err := reader.ReadString('\n')
	password = strings.TrimSuffix(strings.TrimSuffix(password, "\n"), "\r")
	if err != nil || password == "" || len(password) > 472 {
		return 0, "", errInput
	}
	return login, password, nil
}
