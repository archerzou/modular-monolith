package common

import (
	"fmt"
	"regexp"
)

var schemaNamePattern = regexp.MustCompile(`^[a-z][a-z0-9_]*$`)

// QualifiedTable returns "<schema>.<table>" after checking that both are plain identifiers,
// so the outbox and inbox SQL shared by every module can never be injected into.
func QualifiedTable(schema, table string) string {
	if !schemaNamePattern.MatchString(schema) || !schemaNamePattern.MatchString(table) {
		panic(fmt.Sprintf("invalid schema or table name %q.%q", schema, table))
	}
	return schema + "." + table
}
