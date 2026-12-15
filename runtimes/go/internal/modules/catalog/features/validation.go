package features

import "regexp"

var slugAndSKURegex = regexp.MustCompile(`^[a-zA-Z0-9-]+$`)
