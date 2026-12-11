package db

import (
	_ "embed"
	"strings"
)

//go:embed schema.sql
var Schema string

//go:embed discovery.sql
var discoverySchema string

func DiscoverySchemaStatements() []string {
	var statements []string
	for _, statement := range strings.Split(discoverySchema, ";") {
		if statement = strings.TrimSpace(statement); statement != "" {
			statements = append(statements, statement)
		}
	}
	return statements
}
