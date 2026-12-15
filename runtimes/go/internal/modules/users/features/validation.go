package features

import "strings"

func validateEmailBasic(email string) bool {
	trimmed := strings.TrimSpace(email)
	at := strings.IndexByte(trimmed, '@')
	return at > 0 && at < len(trimmed)-1 && !strings.ContainsAny(trimmed, " \t\r\n")
}
